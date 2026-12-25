// application/agentDescribe.ts
//
// The agent bridge's quality-gated VLM description (src/application/
// agentBridge.ts, `apiVersion: 1`). It describes one *offscreen* capture —
// fitted-document, sprite, or region; the stage form (viewport/selection/
// tool overlays) is out of scope — by capturing through the existing
// capture implementation (application/agentCapture.ts, no agent-only
// renderer), compositing that raster over an explicit opaque white
// background for VLM input, and posting the composite through the app's
// own `/describe` transport (src/vlm/vlmClient.ts → src/backend/base.ts)
// with a 60-second request guard.
//
// It is a description, never a verdict: the backend's raw answer and model
// identity pass through untouched — no confidence, no correctness
// judgement is invented, and the answer text never replaces exact raster
// assertions.
//
// Both hashes are returned: the raw capture's SHA-256 (identical to
// `capture()`'s own result for the same spec) and the SHA-256 over the
// white-composited VLM input — the composite is a real pixel change,
// because captured rasters are transparent wherever nothing is drawn.
//
// Expected failures — malformed spec/question, unknown sprite ids, invalid
// rects, `stage` specs, backend errors, timeouts, and responses without
// the model identity — resolve to a structured rejection: never a throw,
// never silent. Nothing mutates the document, nothing is persisted, and
// nothing is scheduled; the captured surface and the composite are both
// throwaway.

import type { RasterSurface } from '@/types/canvas'
import type {
  AgentActionIssue,
  AgentCaptureSpec,
  AgentDescribeCaptureKind,
  AgentDescribeCaptureOutcome,
  AgentDescribeCaptureResult,
} from '@/types/agent'
import { describeImageMeta } from '@/vlm/vlmClient'
import { BackendError } from '@/backend/base'
import {
  canvasPngBase64,
  captureWithSurface,
  issuesOf,
  sha256Hex,
  zCaptureSpec,
} from './agentCapture'

const DEFAULT_TIMEOUT_MS = 60_000

function rejection(
  apiVersion: number,
  kind: AgentDescribeCaptureKind | null,
  error: string,
  issues?: AgentActionIssue[],
): AgentDescribeCaptureOutcome {
  return { ok: false, apiVersion, kind, error, ...(issues ? { issues } : {}) }
}

/** The VLM input: the capture raster drawn over opaque white, throwaway. */
function compositeOverWhite(surface: RasterSurface): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = surface.width
  canvas.height = surface.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('describe: 2D context unavailable for the VLM composite')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(surface.canvas, 0, 0)
  return { width: canvas.width, height: canvas.height, canvas, ctx, markDirty() {} }
}

/**
 * Describe one offscreen capture. The spec and question are validated up
 * front, the capture runs through `captureWithSurface` (settled rendering,
 * journal stamps read at synchronous render time), the raster is
 * composited over opaque white for VLM input, and the composite goes
 * through the existing `/describe` transport. `timeoutMs` overrides the
 * 60-second request guard (tests inject a short one). Expected failures
 * resolve to a structured rejection — never a throw — and nothing mutates
 * the document.
 */
export async function describeCapture(
  spec: unknown,
  question: unknown,
  apiVersion: number,
  options?: { timeoutMs?: number },
): Promise<AgentDescribeCaptureOutcome> {
  const parsedSpec = zCaptureSpec.safeParse(spec)
  if (!parsedSpec.success) {
    return rejection(
      apiVersion,
      null,
      'describe spec failed schema validation',
      issuesOf(parsedSpec.error),
    )
  }
  const request = parsedSpec.data as AgentCaptureSpec
  if (typeof question !== 'string' || question.length === 0) {
    return rejection(apiVersion, null, 'question must be a non-empty string')
  }

  // The stage form carries viewport/selection/tool overlays — not offered.
  if (request.kind === 'stage') {
    return rejection(
      apiVersion,
      null,
      "the 'stage' capture kind is out of scope for VLM descriptions",
    )
  }
  const kind = request.kind

  const { outcome, surface } = await captureWithSurface(spec, apiVersion)
  if (!outcome.ok || !surface) {
    return rejection(
      apiVersion,
      kind,
      outcome.ok ? 'describe: capture surface unavailable' : outcome.error,
      outcome.ok ? undefined : outcome.issues,
    )
  }

  try {
    const input = compositeOverWhite(surface)
    const vlmInputSha256 = await sha256Hex(
      input.ctx.getImageData(0, 0, input.width, input.height).data,
    )
    const dataUrl = `data:image/png;base64,${await canvasPngBase64(input.canvas)}`
    const meta = await describeImageMeta(
      dataUrl,
      question,
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
    const result: AgentDescribeCaptureResult = {
      ok: true,
      apiVersion,
      kind,
      question,
      answer: meta.answer,
      model: meta.model,
      modelRevision: meta.revision,
      width: outcome.width,
      height: outcome.height,
      revision: outcome.revision,
      eventSequence: outcome.eventSequence,
      sha256: outcome.sha256,
      vlmInputSha256,
    }
    return result
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // Typed backend failures carry their stable code — surface it.
    const code = error instanceof BackendError ? ` (${error.code})` : ''
    return rejection(apiVersion, kind, `describe failed: ${detail}${code}`)
  }
}
