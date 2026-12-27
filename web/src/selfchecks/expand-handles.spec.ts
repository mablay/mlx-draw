// src/selfchecks/expand-handles.spec.ts
//
// Self-check fixtures for Expand's frame on the canvas and its tint: the
// handles sit on the frame's corners and edge midpoints through a rotated,
// scaled (and mirrored) sprite transform; a handle drag moves exactly the
// sides it names, follows the pointer to the sprite pixel through the
// inverse transform, crops into the sprite, settles on the sprite's own edge
// and keeps some of the picture; the resize cursor
// turns with the sprite; the tint, cut to the frame, spans exactly the
// frame's world corners; the readout label's text; and the shared preview:
// shown only for the Generate tool in Expand mode on one idle sprite, the
// tint following the frame, one reduced build shared with the availability
// check, and the cost of that build.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { CheckResult } from './sizes.spec'
import { expandUnavailableReason } from '@/application/replaceAvailability'
import { expandReadoutLines, expandTintPlacement } from '@/canvas/expandHandles'
import {
  dragExtension,
  frameCorners,
  frameHandleCursor,
  frameHandlePoints,
  worldToSpriteLocal,
  type FrameHandle,
} from '@/canvas/frameHandles'
import { reducedExpandMask } from '@/canvas/expandMask'
import { planExpand, type ExpandPlan } from '@/canvas/expandPlan'
import { spriteWorldTransform } from '@/canvas/geometry'
import { snapTolerance } from '@/canvas/snapping'
import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useExpandPreview } from '@/composables/useExpandPreview'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, SpriteId, SpriteMargins, Transform, Vector2 } from '@/types/canvas'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
}

function expectPointNear(actual: Vector2, expected: Vector2, tol: number, label: string): void {
  if (Math.abs(actual.x - expected.x) > tol || Math.abs(actual.y - expected.y) > tol) {
    throw new Error(
      `${label}: ${actual.x.toFixed(3)},${actual.y.toFixed(3)}, expected ${expected.x.toFixed(3)},${expected.y.toFixed(3)}`,
    )
  }
}

function margins(patch: Partial<SpriteMargins>): SpriteMargins {
  return { left: 0, top: 0, right: 0, bottom: 0, ...patch }
}

/** An opaque sprite with a fully set mask. */
function solidSprite(
  id: string,
  width: number,
  height: number,
  transform: Transform,
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = 'rgb(200, 60, 40)'
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.content.markDirty()
  triplet.mask.ctx.fillStyle = 'white'
  triplet.mask.ctx.fillRect(0, 0, width, height)
  triplet.mask.markDirty()
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

/** A sprite stand-in for the pure geometry: only its size and transform are read. */
function placed(width: number, height: number, transform: Transform): CanvasSprite {
  return { content: { width, height }, transform } as CanvasSprite
}

const ROTATED: Transform = { x: 300, y: 120, scaleX: 1.5, scaleY: 0.75, rotation: 30 }
/** The size of the sprites the drags act on, and a drag that never snaps. */
const SIZE = { width: 200, height: 100 }
const FREE: Vector2 = { x: 0, y: 0 }
const MIRRORED: Transform = { x: -40, y: 60, scaleX: -2, scaleY: 1, rotation: 90 }

function plan(width: number, height: number, extension: Partial<SpriteMargins>): ExpandPlan {
  const planned = planExpand(width, height, extension)
  if (!planned.ok) throw new Error(`plan refused: ${planned.reason}`)
  return planned.plan
}

async function geometryChecks(check: Check): Promise<void> {
  await check('handles sit on the frame corners and edge midpoints through the transform', () => {
    for (const transform of [ROTATED, MIRRORED]) {
      const sprite = placed(200, 100, transform)
      const ext = margins({ left: 10, top: 20, right: 30, bottom: 40 })
      const world = spriteWorldTransform(sprite)
      const points = new Map(frameHandlePoints(sprite, ext).map((h) => [h.handle, h.point]))
      const expected: Record<FrameHandle, Vector2> = {
        left: { x: -10, y: 60 },
        right: { x: 230, y: 60 },
        top: { x: 110, y: -20 },
        bottom: { x: 110, y: 140 },
        'top-left': { x: -10, y: -20 },
        'top-right': { x: 230, y: -20 },
        'bottom-left': { x: -10, y: 140 },
        'bottom-right': { x: 230, y: 140 },
      }
      for (const [handle, local] of Object.entries(expected)) {
        expectPointNear(points.get(handle as FrameHandle)!, world.point(local), 1e-6, handle)
      }
      const corners = frameCorners(sprite, ext)
      expectPointNear(corners[0]!, world.point({ x: -10, y: -20 }), 1e-6, 'outline top-left')
      expectPointNear(corners[2]!, world.point({ x: 230, y: 140 }), 1e-6, 'outline bottom-right')
    }
  })

  await check(
    'a drag follows the pointer to the sprite pixel through a rotated, scaled sprite',
    () => {
      const sprite = placed(200, 100, ROTATED)
      const world = spriteWorldTransform(sprite)
      const start = margins({ left: 5, top: 7 })
      // The pointer grabs the right handle slightly off its centre.
      const grab = world.point({ x: 201.3, y: 52 })
      const startLocal = worldToSpriteLocal(sprite, grab)
      expectPointNear(startLocal, { x: 201.3, y: 52 }, 1e-6, 'inverse transform')
      // Moving 37.4 sprite px along the sprite's own x axis (and a little across it).
      const to = worldToSpriteLocal(sprite, world.point({ x: 238.7, y: 61 }))
      expectEq(
        dragExtension('right', start, startLocal, to, SIZE, FREE),
        margins({ left: 5, top: 7, right: 37 }),
        'right handle: only the right side moves, rounded to the pixel',
      )
      expectEq(
        dragExtension('bottom-left', start, startLocal, to, SIZE, FREE),
        margins({ left: -32, top: 7, bottom: 9 }),
        'bottom-left: left crops into the sprite, bottom grows',
      )
      const outward = worldToSpriteLocal(sprite, world.point({ x: 160, y: 20 }))
      expectEq(
        dragExtension('top-left', start, startLocal, outward, SIZE, FREE),
        margins({ left: 46, top: 39 }),
        'top-left: both sides grow outward',
      )
      expectEq(
        dragExtension(
          'left',
          start,
          startLocal,
          { x: startLocal.x + 500, y: startLocal.y },
          SIZE,
          FREE,
        ),
        margins({ left: -136, top: 7 }),
        'a drag across the sprite keeps 64 px of the picture',
      )
      expectEq(
        dragExtension(
          'left',
          margins({ right: -50 }),
          startLocal,
          { x: startLocal.x + 500, y: startLocal.y },
          SIZE,
          FREE,
        ),
        margins({ left: -86, right: -50 }),
        'the other side counts towards the picture kept',
      )
    },
  )

  await check('a mirrored sprite drags in its own axes', () => {
    const sprite = placed(200, 100, MIRRORED)
    const world = spriteWorldTransform(sprite)
    const from = worldToSpriteLocal(sprite, world.point({ x: 200, y: 50 }))
    const to = worldToSpriteLocal(sprite, world.point({ x: 260, y: 50 }))
    expectEq(
      dragExtension('right', margins({}), from, to, SIZE, FREE),
      margins({ right: 60 }),
      'right side grows by the local travel',
    )
  })

  await check('a side settles on the sprite edge within 8 screen px, at any zoom and scale', () => {
    for (const transform of [ROTATED, MIRRORED]) {
      for (const zoom of [0.25, 1, 4]) {
        const tolerance = {
          x: snapTolerance(zoom, transform.scaleX),
          y: snapTolerance(zoom, transform.scaleY),
        }
        const start = margins({ right: 90, bottom: 90 })
        // The pointer's travel that leaves each side `px` screen px from the edge.
        const at = (px: number) =>
          dragExtension(
            'bottom-right',
            start,
            { x: 0, y: 0 },
            {
              x: px / (zoom * Math.abs(transform.scaleX)) - 90,
              y: px / (zoom * transform.scaleY) - 90,
            },
            { width: 1000, height: 1000 },
            tolerance,
          )
        const label = `zoom ${zoom}, scale ${transform.scaleX}`
        expectEq(at(7.9), margins({}), `${label}: settles from outside`)
        expectEq(at(-7.9), margins({}), `${label}: settles from inside`)
        expectTrue(at(12).right > 0 && at(12).bottom > 0, `${label}: free outside`)
        expectTrue(at(-12).right < 0 && at(-12).bottom < 0, `${label}: free inside`)
      }
    }
  })

  await check('the resize cursor turns with the sprite', () => {
    const upright: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
    expectEq(frameHandleCursor('right', upright), 'ew-resize', 'right, upright')
    expectEq(frameHandleCursor('bottom-right', upright), 'nwse-resize', 'corner, upright')
    expectEq(frameHandleCursor('top-right', upright), 'nesw-resize', 'top-right, upright')
    expectEq(
      frameHandleCursor('right', { ...upright, rotation: 90 }),
      'ns-resize',
      'right, a quarter turn',
    )
    expectEq(
      frameHandleCursor('right', { ...upright, rotation: 40 }),
      'nwse-resize',
      'right, turned 40°',
    )
  })

  await check('the tint, cut to the frame, spans exactly the frame through the transform', () => {
    const sprite = placed(300, 200, ROTATED)
    const p = plan(300, 200, { right: 140, bottom: 33 })
    // The reduced mask covers the render rect, at about 256 px.
    const maskW = 256
    const maskH = Math.round((256 * p.render.height) / p.render.width)
    const tint = expandTintPlacement(sprite, p, maskW, maskH)
    expectTrue(tint.crop.x >= 0 && tint.crop.y >= 0, 'crop starts inside the mask')
    expectTrue(tint.crop.x + tint.crop.width <= maskW + 1e-9, 'crop ends inside the mask (x)')
    expectTrue(tint.crop.y + tint.crop.height <= maskH + 1e-9, 'crop ends inside the mask (y)')
    const placedTint = spriteWorldTransform({ transform: tint.transform } as CanvasSprite)
    const corners = frameCorners(sprite, p.extension)
    expectPointNear(placedTint.point({ x: 0, y: 0 }), corners[0]!, 1e-6, 'tint top-left')
    expectPointNear(
      placedTint.point({ x: tint.crop.width, y: tint.crop.height }),
      corners[2]!,
      1e-6,
      'tint bottom-right',
    )
    const surplus = p.renderMargins.right - p.extension.right
    expectTrue(surplus > 0, 'the case has a render surplus beyond the frame')
    const rectW = 300 + p.renderMargins.left + p.renderMargins.right
    expectTrue(
      Math.abs(maskW - (tint.crop.x + tint.crop.width) - (surplus * maskW) / rectW) < 1e-6,
      'the surplus is cut from the crop',
    )
  })

  await check('the readout label names the size, the sides added and the detail', () => {
    const p = plan(832, 1216, { left: 208, right: 208, bottom: 608 })
    const lines = expandReadoutLines(p.readout)
    expectEq(lines[0], '1248 × 1824', 'size line')
    expectEq(lines[1], 'left +25 %, right +25 %, bottom +50 %', 'sides line')
    const cropped = expandReadoutLines(plan(1216, 832, { left: -700, right: 600 }).readout)
    expectEq(cropped[1], 'left −58 %, right +49 %', 'a cropped side')
    expectEq(lines[2], `new area at ${Math.round(p.readout.detail * 100)} % detail`, 'detail line')
  })
}

/** Run `body` with only `sprites` in the document, then restore tool, mode, selection, frame and sprites. */
async function withFixture(
  sprites: CanvasSprite[],
  body: () => Promise<void> | void,
): Promise<void> {
  const doc = useDocumentStore()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const frame = useExpandFrame()
  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const toolSnapshot = session.activeTool.value
  const modeSnapshot = prefs.lastGenerationMode.value
  try {
    for (const s of spritesSnapshot) doc.removeSprite(s.id)
    for (const s of sprites) doc.addSprite(s)
    await body()
  } finally {
    frame.reset()
    for (const s of doc.sprites.value.slice()) doc.removeSprite(s.id)
    for (const s of spritesSnapshot) doc.addSprite(s)
    session.replaceSelection([...selectionSnapshot])
    session.setActiveTool(toolSnapshot)
    prefs.lastGenerationMode.value = modeSnapshot
    await nextTick()
  }
}

async function previewChecks(check: Check): Promise<void> {
  const id = 'expand-preview' as SpriteId
  await check('the frame shows for the Generate tool in Expand mode on one idle sprite', () =>
    withFixture([solidSprite(id, 320, 240, ROTATED)], async () => {
      const session = useSessionState()
      const prefs = useUiPrefs()
      const preview = useExpandPreview()
      const frame = useExpandFrame()
      session.setActiveTool('generate')
      prefs.lastGenerationMode.value = 'expand'
      session.replaceSelection([id])
      await nextTick()
      expectTrue(preview.frameShown.value, 'shown')
      expectEq(preview.tint.value, null, 'no tint for a zero frame')

      frame.setExtension(id, { right: 120 })
      const first = preview.tint.value
      if (!first) throw new Error('no tint for a frame that adds area')
      frame.setExtension(id, { left: -100, right: 160 })
      const second = preview.tint.value
      if (!second) throw new Error('no tint after the frame grew')
      expectTrue(second.surface !== first.surface, 'the tint is rebuilt as the frame changes')
      const corners = frameCorners(
        solidSprite(id, 320, 240, ROTATED),
        margins({ left: -100, right: 160 }),
      )
      const placedTint = spriteWorldTransform({ transform: second.transform } as CanvasSprite)
      expectPointNear(placedTint.point({ x: 0, y: 0 }), corners[0]!, 1e-6, 'cropped tint start')
      expectPointNear(
        placedTint.point({ x: second.crop.width, y: second.crop.height }),
        corners[2]!,
        1e-6,
        'cropped tint end',
      )

      prefs.lastGenerationMode.value = 'replace'
      await nextTick()
      expectTrue(!preview.frameShown.value, 'hidden in Replace mode')
      prefs.lastGenerationMode.value = 'expand'
      session.setActiveTool('select')
      await nextTick()
      expectTrue(!preview.frameShown.value, 'hidden for another tool')
      expectEq(preview.tint.value, null, 'no tint for another tool')
      expectTrue(preview.hole.value !== null, 'the build still serves the panel')
      session.setActiveTool('generate')
      session.replaceSelection([])
      await nextTick()
      expectTrue(!preview.frameShown.value, 'hidden without a selection')
    }),
  )

  await check('the panel and the action share the reduced build', () =>
    withFixture([solidSprite(id, 320, 240, ROTATED)], async () => {
      const session = useSessionState()
      const prefs = useUiPrefs()
      const preview = useExpandPreview()
      const frame = useExpandFrame()
      const doc = useDocumentStore()
      session.setActiveTool('generate')
      prefs.lastGenerationMode.value = 'expand'
      session.replaceSelection([id])
      await nextTick()
      frame.setExtension(id, { left: 64, top: 40 })
      const p = plan(320, 240, { left: 64, top: 40 })
      const shared = preview.hole.value
      expectTrue(shared !== null && shared.ok, 'the session build has a hole')
      expectTrue(
        preview.reducedHole(doc.document.value, id, p) === shared,
        'the same frame reuses the session build',
      )
      const other = plan(320, 240, { left: 64 })
      expectTrue(
        preview.reducedHole(doc.document.value, id, other) !== shared,
        'another frame builds its own',
      )
      expectEq(
        expandUnavailableReason(
          [id],
          doc.document.value,
          undefined,
          frame.extensionFor(id),
          preview.reducedHole,
        ),
        null,
        'availability through the shared build',
      )
    }),
  )
}

async function timingChecks(results: CheckResult[]): Promise<void> {
  // About one megapixel, rotated, expanded on two sides: the reduced build
  // runs once per frame change during a drag.
  const sprite = solidSprite('expand-timing', 1024, 1024, ROTATED)
  let ms = NaN
  await withFixture([sprite], () => {
    const doc = useDocumentStore().document.value
    const p = plan(1024, 1024, { right: 300, bottom: 200 })
    reducedExpandMask(doc, sprite.id, p)
    const runs = 20
    const t0 = performance.now()
    for (let i = 0; i < runs; i++) reducedExpandMask(doc, sprite.id, p)
    ms = (performance.now() - t0) / runs
  })
  results.push({
    name: `the reduced build stays well inside one animation frame (${ms.toFixed(1)} ms)`,
    pass: ms < 16,
    actual: `${ms.toFixed(1)} ms`,
    expected: '< 16 ms',
  })
}

type Check = (name: string, fn: () => Promise<void> | void) => Promise<void>

export async function runExpandHandlesSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check: Check = async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
  await geometryChecks(check)
  await previewChecks(check)
  await timingChecks(results)
  return results
}
