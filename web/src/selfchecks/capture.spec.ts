// src/selfchecks/capture.spec.ts
//
// Agent-bridge capture self-check: the four capture forms routed through
// the existing renderer — the registered Konva stage at 1:1 CSS pixels
// (overlays included, DOM panels excluded via the stage-sized frame),
// document-fitted (1MP-floor dims, blank fallback), single-sprite export
// (native dims, effective opacity, source unmutated), and the world-rect
// region extract — plus revision/event stamps equal to the live journal at
// render time and re-stamped after a real document change (never cached),
// deterministic dims/SHA-256 across unchanged captures, sample extraction
// matching independent getImageData reads, region/sprite SHA equality with
// the renderer's own output for the same input, PNG encoding, and
// structured rejections for every invalid input without mutation or
// revision advance.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CheckResult } from './sizes.spec'
import type { AgentCaptureOutcome, AgentCaptureResult, AgentCaptureSample } from '@/types/agent'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'
import { computeDims } from '@/backend/sizes'
import { visibleContentBounds } from '@/canvas/bounds'
import { spriteWorldRect } from '@/canvas/geometry'
import {
  extractFlattenedClipInRect,
  flattenDocumentFitted,
  renderSpriteForExport,
} from '@/canvas/render'
import { capture, dispatch, snapshot } from '@/application/agentBridge'
import { documentRevision, eventSequence } from '@/application/journal'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useStageBridge } from '@/composables/useStageBridge'
import { useViewport } from '@/composables/useViewport'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

type CheckAssert = (name: string, fn: () => Promise<void> | void) => Promise<void>

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}

// --- shared helpers ------------------------------------------------------------

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function solidSprite(
  id: string,
  width: number,
  height: number,
  color: string,
  transform: Partial<CanvasSprite['transform']> = {},
): CanvasSprite {
  const content = createSurface(width, height)
  content.ctx.fillStyle = color
  content.ctx.fillRect(0, 0, width, height)
  content.markDirty()
  const mask = createSurface(width, height)
  mask.ctx.fillStyle = 'rgb(255, 255, 255)'
  mask.ctx.fillRect(0, 0, width, height)
  const composite = createSurface(width, height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, ...transform },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

/** Independent SHA-256 over a surface's raw RGBA bytes (row-major from (0,0)). */
async function sha256Hex(surface: RasterSurface): Promise<string> {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Byte-exact comparison of two surfaces' raw RGBA. */
function expectBytesEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${label}: dims differ (${a.width}×${a.height} vs ${b.width}×${b.height})`)
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

/** Decode a base64 PNG into a raster surface (PNG is lossless). */
async function pngBase64ToSurface(base64: string): Promise<RasterSurface> {
  const image = new Image()
  image.src = `data:image/png;base64,${base64}`
  await image.decode()
  const surface = createSurface(image.naturalWidth, image.naturalHeight)
  surface.ctx.drawImage(image, 0, 0)
  return surface
}

/** Unwrap a capture outcome, failing with the rejection's error when not ok. */
function expectCaptureOk(outcome: AgentCaptureOutcome, label: string): AgentCaptureResult {
  if (!outcome.ok) {
    throw new Error(`${label}: expected a successful capture, got rejection: ${outcome.error}`)
  }
  return outcome
}

/** Compare returned samples against an independent read of the same surface. */
function expectSamplesMatch(
  samples: AgentCaptureSample[],
  surface: RasterSurface,
  label: string,
): void {
  for (const sample of samples) {
    const pixel = surface.ctx.getImageData(sample.x, sample.y, 1, 1).data
    expectEq(
      sample.rgba,
      [pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0, pixel[3] ?? 0],
      `${label}: sample (${sample.x}, ${sample.y})`,
    )
  }
}

// --- fixture -------------------------------------------------------------------

const RED_ID = 'capture-red'
const BLUE_ID = 'capture-blue'

/**
 * Two known sprites: opaque red 64×64 at the origin, opaque blue 64×64 at
 * (200, 40) — non-overlapping, hand-derivable pixels everywhere.
 */
function fixtureSprites(): CanvasSprite[] {
  return [
    solidSprite(RED_ID, 64, 64, 'rgb(255, 0, 0)'),
    solidSprite(BLUE_ID, 64, 64, 'rgb(0, 80, 255)', { x: 200, y: 40 }),
  ]
}

/**
 * Isolate the live document to the fixture sprites for the duration of
 * `run`, snapshotting sprites/selection/stacks and restoring them after.
 * Every document change made inside `run` through `dispatch` is undone
 * first so the sprite array restore is byte-clean.
 */
async function withCaptureFixture(run: () => Promise<void>): Promise<void> {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  doc.sprites.value.length = 0
  for (const sprite of fixtureSprites()) doc.addSprite(sprite)
  try {
    await run()
  } finally {
    while (stack.stack.value.undoable.length > undoableSnapshot.length) stack.undo()
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    session.replaceSelection(selectionSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
  }
}

/** World point → captured-output pixel, via the live stage pan/zoom. */
function stagePoint(worldX: number, worldY: number): { x: number; y: number } {
  const { panX, panY, zoom } = useDocumentStore().canvasSettings.value
  return { x: Math.round(panX + worldX * zoom), y: Math.round(panY + worldY * zoom) }
}

// --- the check -----------------------------------------------------------------

export async function runCaptureSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  await withCaptureFixture(async () => {
    const doc = useDocumentStore()
    const document = doc.document.value
    const red = document.sprites.find((o) => o.id === (RED_ID as SpriteId))
    const blue = document.sprites.find((o) => o.id === (BLUE_ID as SpriteId))
    if (!red || !blue) throw new Error('fixture sprites missing')

    // -- stage capture ------------------------------------------------------------

    await assert(
      'stage capture: stage-sized frame (no DOM panels), world pixel at pan/zoom, PNG option',
      async () => {
        const viewport = useViewport().viewport
        const outcome = expectCaptureOk(
          await capture({
            kind: 'stage',
            samples: [stagePoint(32, 32), { x: viewport.width - 3, y: viewport.height - 3 }],
            includePng: true,
          }),
          'stage capture',
        )
        // The capture is exactly the registered Konva stage's frame — the
        // stage spans the viewport and DOM panels live outside it.
        expectEq([outcome.width, outcome.height], [viewport.width, viewport.height], 'stage dims')
        const red = stagePoint(32, 32)
        expectEq(outcome.samples[0]?.x, red.x, 'red sample x')
        expectEq(outcome.samples[0]?.y, red.y, 'red sample y')
        expectEq(outcome.samples[0]?.rgba, [255, 0, 0, 255], 'red pixel')
        expectEq(
          outcome.samples[1]?.rgba,
          [0, 0, 0, 0],
          'empty stage corner stays transparent (no DOM-panel bleed)',
        )
        expectEq(outcome.apiVersion, 1, 'stage capture apiVersion')
        // Stamps equal the live journal at render time (includePng forced
        // async work after the synchronous stamp).
        expectEq(outcome.revision, documentRevision(), 'stage stamp revision')
        expectEq(outcome.eventSequence, eventSequence(), 'stage stamp event sequence')
        expectEq(outcome.pngBase64?.startsWith('iVBORw0KG'), true, 'png payload is a PNG')
      },
    )

    await assert(
      'stage capture includes Konva overlays: a selection overlay changes the capture',
      async () => {
        const before = expectCaptureOk(await capture({ kind: 'stage' }), 'stage before selection')
        const applied = await dispatch({ type: 'selection-set', spriteIds: [BLUE_ID] })
        expectEq(applied.status, 'applied', 'selection-set applied')
        try {
          const after = expectCaptureOk(await capture({ kind: 'stage' }), 'stage after selection')
          if (before.sha256 === after.sha256) {
            throw new Error('selection overlay did not change the stage capture')
          }
        } finally {
          const cleared = await dispatch({ type: 'selection-set', spriteIds: [] })
          expectEq(cleared.status, 'applied', 'selection cleared')
        }
      },
    )

    // -- document-fitted -----------------------------------------------------------

    await assert(
      'document-fitted: pinned fitted dims (1MP floor), SHA equal to the renderer output, samples match an independent read',
      async () => {
        const bounds = visibleContentBounds(document)
        if (!bounds) throw new Error('fixture document has visible bounds')
        const scale =
          bounds.width * bounds.height < 1_000_000
            ? Math.sqrt(1_000_000 / (bounds.width * bounds.height))
            : 1
        const outcome = expectCaptureOk(
          await capture({
            kind: 'document-fitted',
            samples: [
              { x: Math.round(32 * scale), y: Math.round(32 * scale) },
              { x: Math.round(232 * scale), y: Math.round(72 * scale) },
            ],
          }),
          'fitted capture',
        )
        expectEq(
          [outcome.width, outcome.height],
          [Math.ceil(bounds.width * scale), Math.ceil(bounds.height * scale)],
          'fitted dims are the ceil-scaled bounds',
        )
        expectEq(outcome.revision, documentRevision(), 'fitted stamp revision')
        expectEq(outcome.eventSequence, eventSequence(), 'fitted stamp event sequence')

        const independent = flattenDocumentFitted(document)
        expectEq(
          [independent.width, independent.height],
          [outcome.width, outcome.height],
          'independent fitted dims match',
        )
        expectEq(outcome.sha256, await sha256Hex(independent), 'sha == independent fitted render')
        expectSamplesMatch(outcome.samples, independent, 'fitted samples')
      },
    )

    await assert(
      'document-fitted: dims and SHA are deterministic across unchanged captures',
      async () => {
        const first = expectCaptureOk(await capture({ kind: 'document-fitted' }), 'first fitted')
        const second = expectCaptureOk(await capture({ kind: 'document-fitted' }), 'second fitted')
        expectEq([second.width, second.height], [first.width, first.height], 'deterministic dims')
        expectEq(second.sha256, first.sha256, 'deterministic sha')
        expectEq(second.revision, first.revision, 'revision unchanged between captures')
      },
    )

    await assert(
      'document-fitted: blank fallback dims == canvas settings with an empty document',
      async () => {
        const list = doc.sprites.value
        const snapshotSprites = [...list]
        list.length = 0
        try {
          const outcome = expectCaptureOk(
            await capture({ kind: 'document-fitted', samples: [{ x: 0, y: 0 }] }),
            'blank fitted capture',
          )
          expectEq(
            [outcome.width, outcome.height],
            [document.canvasSettings.canvasWidth, document.canvasSettings.canvasHeight],
            'blank fallback dims == canvas settings',
          )
          expectEq(outcome.samples[0]?.rgba, [0, 0, 0, 0], 'blank fallback is transparent')
          expectEq(
            outcome.sha256,
            await sha256Hex(flattenDocumentFitted(document)),
            'sha == independent blank fitted render',
          )
        } finally {
          list.length = 0
          list.push(...snapshotSprites)
        }
      },
    )

    // -- region ---------------------------------------------------------------------

    await assert(
      'region capture: dims follow the size contract and SHA equals extractFlattenedClipInRect for the same rect',
      async () => {
        const rect = { x: 50, y: 20, width: 180, height: 100 }
        const dims = computeDims(rect.width, rect.height)
        // Output-pixel position of world (55, 40): the rect's own origin
        // maps to (0, 0), scaled per axis onto the surface.
        const sampleX = Math.round((55 - rect.x) * (dims.width / rect.width))
        const sampleY = Math.round((40 - rect.y) * (dims.height / rect.height))
        const outcome = expectCaptureOk(
          await capture({ kind: 'region', rect, samples: [{ x: sampleX, y: sampleY }] }),
          'region capture',
        )
        expectEq([outcome.width, outcome.height], [dims.width, dims.height], 'region dims')
        expectEq(outcome.revision, documentRevision(), 'region stamp revision')

        const independent = extractFlattenedClipInRect(document, rect)
        expectEq(
          [independent.width, independent.height],
          [dims.width, dims.height],
          'independent region dims match',
        )
        expectEq(outcome.sha256, await sha256Hex(independent), 'sha == independent region render')
        expectSamplesMatch(outcome.samples, independent, 'region samples')
      },
    )

    // -- sprite ---------------------------------------------------------------------

    await assert(
      'sprite capture: native dims, effective opacity, SHA equals renderSpriteForExport, source unmutated',
      async () => {
        const before = createSurface(blue.composite.width, blue.composite.height)
        before.ctx.drawImage(blue.composite.canvas, 0, 0)

        const outcome = expectCaptureOk(
          await capture({
            kind: 'sprite',
            spriteId: BLUE_ID,
            samples: [{ x: 32, y: 32 }],
            includePng: true,
          }),
          'sprite capture',
        )
        expectEq([outcome.width, outcome.height], [64, 64], 'sprite capture keeps native dims')
        expectEq(outcome.samples[0]?.rgba, [0, 80, 255, 255], 'sprite pixel is the fixture blue')

        const independent = renderSpriteForExport(blue)
        expectEq(outcome.sha256, await sha256Hex(independent), 'sha == independent sprite export')
        expectBytesEqual(blue.composite, before, 'capture leaves the source composite untouched')
      },
    )

    // -- overlay separation + cross-form equivalence -----------------------------------

    await assert(
      'export forms exclude overlays: a selection overlay leaves fitted/sprite/region captures byte-identical',
      async () => {
        const rect = { x: 0, y: 0, width: 264, height: 104 }
        const before = {
          fitted: expectCaptureOk(
            await capture({ kind: 'document-fitted', includePng: true }),
            'fitted before',
          ),
          sprite: expectCaptureOk(
            await capture({ kind: 'sprite', spriteId: BLUE_ID, includePng: true }),
            'sprite before',
          ),
          region: expectCaptureOk(
            await capture({ kind: 'region', rect, includePng: true }),
            'region before',
          ),
        }
        const applied = await dispatch({ type: 'selection-set', spriteIds: [BLUE_ID] })
        expectEq(applied.status, 'applied', 'selection-set applied (drives the overlay)')
        try {
          const after = {
            fitted: expectCaptureOk(
              await capture({ kind: 'document-fitted', includePng: true }),
              'fitted after',
            ),
            sprite: expectCaptureOk(
              await capture({ kind: 'sprite', spriteId: BLUE_ID, includePng: true }),
              'sprite after',
            ),
            region: expectCaptureOk(
              await capture({ kind: 'region', rect, includePng: true }),
              'region after',
            ),
          }
          expectEq(after.fitted.sha256, before.fitted.sha256, 'fitted sha unchanged by the overlay')
          expectEq(after.sprite.sha256, before.sprite.sha256, 'sprite sha unchanged by the overlay')
          expectEq(after.region.sha256, before.region.sha256, 'region sha unchanged by the overlay')
          expectEq(after.fitted.revision, before.fitted.revision, 'selection advanced no revision')
        } finally {
          const cleared = await dispatch({ type: 'selection-set', spriteIds: [] })
          expectEq(cleared.status, 'applied', 'selection cleared')
        }
      },
    )

    await assert(
      'region capture over a sprite bounds equals the sprite export scaled to the contract dims',
      async () => {
        const bounds = spriteWorldRect(blue)
        expectEq([bounds.width, bounds.height], [64, 64], 'blue world rect')
        const outcome = expectCaptureOk(
          await capture({ kind: 'region', rect: bounds, includePng: true }),
          'region over the sprite bounds',
        )
        const dims = computeDims(bounds.width, bounds.height)
        expectEq([outcome.width, outcome.height], [dims.width, dims.height], 'contract dims')

        // Independent oracle: the sprite export render scaled onto the
        // contract dims — a different renderer path (per-sprite export +
        // plain canvas scaling vs the region extractor's world-rect pass).
        const exportSurface = renderSpriteForExport(blue)
        const scaled = createSurface(outcome.width, outcome.height)
        scaled.ctx.drawImage(exportSurface.canvas, 0, 0, outcome.width, outcome.height)
        const decoded = await pngBase64ToSurface(outcome.pngBase64 ?? '')
        expectBytesEqual(decoded, scaled, 'region bytes == scaled sprite export')
      },
    )

    // -- structured rejections ------------------------------------------------------

    await assert(
      'expected errors resolve structured without mutation or revision advance',
      async () => {
        const revisionBefore = documentRevision()
        const expectRejected = async (label: string, spec: unknown): Promise<void> => {
          const outcome = await capture(spec)
          if (outcome.ok) throw new Error(`${label}: expected a structured rejection`)
          if (outcome.error.length === 0) throw new Error(`${label}: rejection carries no error`)
        }

        await expectRejected('malformed spec', { kind: 'nope' })
        await expectRejected('non-object spec', 'stage')
        await expectRejected('sprite without id', { kind: 'sprite' })
        await expectRejected('unknown sprite id', { kind: 'sprite', spriteId: 'capture-ghost' })
        await expectRejected('zero-width rect', {
          kind: 'region',
          rect: { x: 0, y: 0, width: 0, height: 10 },
        })
        await expectRejected('non-integer sample', {
          kind: 'sprite',
          spriteId: RED_ID,
          samples: [{ x: 1.5, y: 0 }],
        })
        await expectRejected('out-of-bounds sample', {
          kind: 'sprite',
          spriteId: RED_ID,
          samples: [{ x: 64, y: 0 }],
        })
        await expectRejected('out-of-bounds sample (region)', {
          kind: 'region',
          rect: { x: 0, y: 0, width: 100, height: 100 },
          samples: [{ x: 10_000, y: 0 }],
        })

        // No registered stage: unregister the live stage, expect the
        // structured rejection, restore.
        const stageBridge = useStageBridge()
        const realStage = stageBridge.activeStage()
        stageBridge.setActiveStage(null)
        try {
          await expectRejected('no registered stage', { kind: 'stage' })
        } finally {
          stageBridge.setActiveStage(realStage)
        }

        expectEq(documentRevision(), revisionBefore, 'rejected captures advance no revision')
        expectEq(doc.sprites.value.length, 2, 'rejected captures mutate no sprites')
        const snap = snapshot()
        expectEq(snap.invariantViolations, [], 'document stays invariant-clean')
      },
    )

    // -- stamp freshness ------------------------------------------------------------

    await assert(
      'the revision stamp is not cached: a real document change re-stamps the next capture',
      async () => {
        const before = expectCaptureOk(await capture({ kind: 'document-fitted' }), 'before change')
        const applied = await dispatch({
          type: 'sprite-set-opacity',
          spriteId: RED_ID,
          opacity: 0.5,
        })
        expectEq(applied.status, 'applied', 'opacity dispatch applied')
        const after = expectCaptureOk(await capture({ kind: 'document-fitted' }), 'after change')
        expectEq(after.revision, before.revision + 1, 'stamp follows the real revision bump')
        expectEq(after.revision, documentRevision(), 'stamp equals the live revision')
        if (after.sha256 === before.sha256) {
          throw new Error('opacity change did not change the fitted capture')
        }
      },
    )
  })

  logResults('capture', results)
  return results
}
