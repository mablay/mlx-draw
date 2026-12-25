// application/agentCapture.ts
//
// The agent bridge's capture implementation (src/application/agentBridge.ts,
// `apiVersion: 1`). It settles the live rendering, then captures stage/
// document/sprite/region pixels on demand — never an agent-only renderer:
// every form routes through the existing scene renderer and per-sprite
// export (src/canvas/render.ts), and the stage form synchronously re-draws
// the registered Konva stage (src/composables/useStageBridge.ts), whose
// layers include the viewport/selection/tool overlays but no DOM panels.
//
// Ordering contract: Vue settlement (`nextTick`) and pending
// animation-frame draws drain first, then the capture surface is produced
// synchronously and the journal's committed-document revision and event
// sequence are stamped at that synchronous render time — before any async
// hashing or PNG encoding runs, so later async work cannot relabel pixels.
//
// The captured raster is a detached, throwaway surface: it is never
// written into the document, never persisted, and never scheduled.
// Expected failures (malformed spec, unknown sprite id, invalid rect,
// out-of-bounds sample, no registered stage) resolve to a structured
// rejection — never a throw, never silent — and mutate nothing.
//
// The result contracts live in src/types/agent.ts (the capture section —
// the only bridge shapes that carry raster-derived data).
//
// `describeCapture` (application/agentDescribe.ts) reuses this module's
// primitives: the spec schema, the zod-issue flattening, the SHA-256/PNG
// encoding helpers, and `captureWithSurface` — the capture core that also
// hands back the detached throwaway surface so the VLM input can be
// composited without a PNG round-trip. One capture implementation, no
// parallel raster logic.

import { nextTick } from 'vue'
import type Konva from 'konva'
import { z } from 'zod'
import {
  extractFlattenedClipInRect,
  flattenDocumentFitted,
  renderSpriteForExport,
} from '@/canvas/render'
import type { RasterSurface, SpriteId, WorldBounds } from '@/types/canvas'
import type {
  AgentActionIssue,
  AgentCaptureKind,
  AgentCaptureOutcome,
  AgentCaptureResult,
  AgentCaptureSample,
  AgentCaptureSpec,
} from '@/types/agent'
import { documentRevision, eventSequence } from './journal'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useStageBridge } from '@/composables/useStageBridge'

// ---------------------------------------------------------------------------
// Spec validation — untrusted JSON in, strict schema
// ---------------------------------------------------------------------------

// Zod 4's z.number() rejects NaN and ±Infinity by default; .int() also
// rejects fractional sample coordinates.
const zSampleRequest = z.strictObject({ x: z.number().int(), y: z.number().int() })

const zWorldRect = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
})

/** The capture spec schema, shared with agentDescribe (describeCapture). */
export const zCaptureSpec = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stage'),
    samples: z.array(zSampleRequest).optional(),
    includePng: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('document-fitted'),
    samples: z.array(zSampleRequest).optional(),
    includePng: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('sprite'),
    spriteId: z.string() as unknown as z.ZodType<SpriteId>,
    samples: z.array(zSampleRequest).optional(),
    includePng: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('region'),
    rect: zWorldRect,
    samples: z.array(zSampleRequest).optional(),
    includePng: z.boolean().optional(),
  }),
])

/** Flatten a zod error into the bridge's issue shape (shared with agentDescribe). */
export function issuesOf(error: z.ZodError): AgentActionIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }))
}

// ---------------------------------------------------------------------------
// Settlement + rendering
// ---------------------------------------------------------------------------

/** Drain `rounds` animation frames so pending Konva batch draws commit. */
function drainAnimationFrames(rounds: number): Promise<void> {
  return new Promise((resolve) => {
    let remaining = rounds
    const tick = (): void => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

/** Vue settlement first, then the pending animation-frame draws. */
async function settleRendering(): Promise<void> {
  await nextTick()
  await drainAnimationFrames(2)
}

/** Wrap an already-rendered canvas (Konva's stage export) as a throwaway surface. */
function surfaceFromCanvas(canvas: HTMLCanvasElement): RasterSurface {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('capture: 2D context unavailable on the captured canvas')
  return { width: canvas.width, height: canvas.height, canvas, ctx, markDirty() {} }
}

/** Synchronously draw the registered stage at 1:1 CSS pixels. */
function renderRegisteredStage(stage: Konva.Stage): RasterSurface {
  return surfaceFromCanvas(
    stage.toCanvas({ x: 0, y: 0, width: stage.width(), height: stage.height(), pixelRatio: 1 }),
  )
}

// ---------------------------------------------------------------------------
// Encoding — the async tail that must never relabel the pixels
// (the helpers are shared with agentDescribe's VLM-input encoding)
// ---------------------------------------------------------------------------

export async function sha256Hex(data: Uint8ClampedArray): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function canvasPngBase64(canvas: HTMLCanvasElement): Promise<string> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('capture: png encode failed'))),
      'image/png',
    )
  })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/**
 * Capture the requested form. The spec is runtime-validated, sprite ids
 * resolve against live state up front, rendering settles (nextTick → rAF
 * drain → synchronous draw), and only then are the journal stamps read —
 * synchronously at render time. Sample coordinates are validated against
 * the captured dimensions the moment the surface exists, still before any
 * async encoding. Every expected failure resolves to a structured
 * rejection; the document is never mutated.
 *
 * Besides the outcome, the detached throwaway capture surface is handed
 * back (present only on success) for in-process consumers — the bridge's
 * public `capture()` unwraps the outcome, and `describeCapture`
 * (application/agentDescribe.ts) composites the raster over white for VLM
 * input without a PNG round-trip.
 */
export interface DetachedCapture {
  outcome: AgentCaptureOutcome
  /** The captured throwaway surface, present only when the outcome succeeded. */
  surface: RasterSurface | null
}

export async function captureWithSurface(
  spec: unknown,
  apiVersion: number,
): Promise<DetachedCapture> {
  const parsed = zCaptureSpec.safeParse(spec)
  if (!parsed.success) {
    return {
      outcome: {
        ok: false,
        apiVersion,
        kind: null,
        error: 'capture spec failed schema validation',
        issues: issuesOf(parsed.error),
      },
      surface: null,
    }
  }
  const request = parsed.data as AgentCaptureSpec
  const kind: AgentCaptureKind = request.kind

  const doc = useDocumentStore()
  const document = doc.document.value

  // Live-state validation up front — no settlement, no mutation.
  if (request.kind === 'sprite') {
    const sprite = document.sprites.find((o) => o.id === request.spriteId)
    if (!sprite) {
      return {
        outcome: {
          ok: false,
          apiVersion,
          kind,
          error: `unknown sprite id "${request.spriteId}"`,
        },
        surface: null,
      }
    }
  }
  if (request.kind === 'stage') {
    if (!useStageBridge().activeStage()) {
      return {
        outcome: {
          ok: false,
          apiVersion,
          kind,
          error: 'no Konva stage is registered (the canvas stage is not mounted)',
        },
        surface: null,
      }
    }
  }

  await settleRendering()

  try {
    let surface: RasterSurface
    switch (request.kind) {
      case 'stage': {
        const stage = useStageBridge().activeStage()
        if (!stage) {
          return {
            outcome: {
              ok: false,
              apiVersion,
              kind,
              error: 'no Konva stage is registered (the canvas stage is not mounted)',
            },
            surface: null,
          }
        }
        surface = renderRegisteredStage(stage)
        break
      }
      case 'document-fitted':
        surface = flattenDocumentFitted(document)
        break
      case 'sprite': {
        const sprite = document.sprites.find((o) => o.id === request.spriteId)
        if (!sprite) {
          return {
            outcome: {
              ok: false,
              apiVersion,
              kind,
              error: `unknown sprite id "${request.spriteId}"`,
            },
            surface: null,
          }
        }
        surface = renderSpriteForExport(sprite)
        break
      }
      case 'region': {
        const rect: WorldBounds = request.rect
        surface = extractFlattenedClipInRect(document, rect)
        break
      }
    }

    // The stamps are read synchronously at render time — before any await.
    const revision = documentRevision()
    const eventSequenceStamp = eventSequence()

    // Samples: in-bounds against the just-captured surface, still synchronous.
    const samples: AgentCaptureSample[] = []
    for (const sampleRequest of request.samples ?? []) {
      const { x, y } = sampleRequest
      if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) {
        return {
          outcome: {
            ok: false,
            apiVersion,
            kind,
            error: `sample (${x}, ${y}) is out of bounds for a ${surface.width}×${surface.height} capture`,
          },
          surface: null,
        }
      }
      const pixel = surface.ctx.getImageData(x, y, 1, 1).data
      samples.push({
        x,
        y,
        rgba: [pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0, pixel[3] ?? 0],
      })
    }

    const sha256 = await sha256Hex(
      surface.ctx.getImageData(0, 0, surface.width, surface.height).data,
    )
    const result: AgentCaptureResult = {
      ok: true,
      apiVersion,
      kind,
      width: surface.width,
      height: surface.height,
      revision,
      eventSequence: eventSequenceStamp,
      sha256,
      samples,
    }
    if (request.includePng === true) {
      result.pngBase64 = await canvasPngBase64(surface.canvas)
    }
    return { outcome: result, surface }
  } catch (error) {
    return {
      outcome: {
        ok: false,
        apiVersion,
        kind,
        error: `capture failed: ${error instanceof Error ? error.message : String(error)}`,
      },
      surface: null,
    }
  }
}

/** The bridge's public capture: the outcome alone, never the surface. */
export async function capture(spec: unknown, apiVersion: number): Promise<AgentCaptureOutcome> {
  return (await captureWithSurface(spec, apiVersion)).outcome
}
