// src/selfchecks/brush-preview.spec.ts
//
// Brush live-preview compositor fixtures: for every paint mode, the
// preview of a hover dab and of a stroke in progress must equal, byte for
// byte, the composite a real release produces — on a sprite whose mask
// hides, partly hides and reveals content, at fractional points with a
// soft stamp. Moving the dab, abandoning a stroke and rebasing must leave
// no trace outside the current effect. In the mask modes the preview's mask
// picture must equal the mask that release commits, in all of these cases.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import {
  createBrushPreview,
  type BrushPreview,
  type BrushPreviewEffect,
} from '@/tools/brush-preview'
import { beginLocalStroke, brushTipAt, type LocalStrokeRasterizer } from '@/tools/brush-stroke'
import {
  brushTargetFor,
  type BrushPaintMode,
  type BrushSettings,
  type BrushTarget,
} from '@/types/brush'
import type { RasterSurface, SpriteId, Vector2 } from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

const W = 72
const H = 56
const SPRITE_ID = 'brush-preview-spec' as SpriteId
const COLOR = '#3366ff'
/** Soft stamp, fractional radius (0.31 · 56 / 2 = 8.68 px), opacity below 1. */
const SETTINGS: BrushSettings = { sizeRatio: 0.31, hardness: 0.4, opacity: 0.7 }
const MODES: BrushPaintMode[] = ['paint', 'erase', 'mask-reveal', 'mask-hide']

/** Content: a two-axis color ramp with a partly transparent band. */
function makeContent(): RasterSurface {
  const surface = createRasterSurface(W, H)
  const image = surface.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      image.data[i] = (x * 255) / W
      image.data[i + 1] = (y * 255) / H
      image.data[i + 2] = 128
      image.data[i + 3] = y > 40 && y < 48 ? 120 : 255
    }
  }
  surface.ctx.putImageData(image, 0, 0)
  return surface
}

/** Mask: hidden on the left third, a ramp in the middle, revealed on the right. */
function makeMask(): RasterSurface {
  const surface = createRasterSurface(W, H)
  const image = surface.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      image.data[i] = 255
      image.data[i + 1] = 255
      image.data[i + 2] = 255
      image.data[i + 3] = x < 24 ? 0 : x < 48 ? ((x - 24) * 255) / 24 : 255
    }
  }
  surface.ctx.putImageData(image, 0, 0)
  return surface
}

function rasterOf(target: BrushTarget, content: RasterSurface, mask: RasterSurface): RasterSurface {
  return target.kind === 'sprite-alpha' ? mask : content
}

/** The composite a real stroke through `points` produces once released. */
function committedComposite(
  target: BrushTarget,
  content: RasterSurface,
  mask: RasterSurface,
  points: Vector2[],
): RasterSurface {
  const after = committedRaster(target, content, mask, points)
  return target.kind === 'sprite-alpha'
    ? compositeThroughMask(content, after)
    : compositeThroughMask(after, mask)
}

/** The content or mask a real stroke through `points` commits. */
function committedRaster(
  target: BrushTarget,
  content: RasterSurface,
  mask: RasterSurface,
  points: Vector2[],
): RasterSurface {
  const rasterizer = beginLocalStroke(
    target,
    SETTINGS,
    COLOR,
    rasterOf(target, content, mask),
    points[0]!,
  )
  rasterizer.addPoints(points.slice(1))
  return rasterizer.finish().after
}

/** The preview's mask picture equals `expected` (mask modes), or was never made (content modes). */
function expectMaskView(
  target: BrushTarget,
  preview: BrushPreview,
  expected: () => RasterSurface,
  label: string,
): void {
  const { maskView } = preview
  if (target.kind !== 'sprite-alpha') {
    if (maskView) throw new Error(`${label}: a content mode must not create a mask picture`)
    return
  }
  if (!maskView) throw new Error(`${label}: no mask picture`)
  expectBytesEqual(maskView, expected(), `${label} mask`)
}

function hoverEffect(
  target: BrushTarget,
  content: RasterSurface,
  mask: RasterSurface,
  local: Vector2,
): BrushPreviewEffect {
  return {
    target,
    opacity: SETTINGS.opacity,
    stroke: null,
    tip: brushTipAt(target, SETTINGS, COLOR, rasterOf(target, content, mask), local),
  }
}

function strokeEffect(target: BrushTarget, rasterizer: LocalStrokeRasterizer): BrushPreviewEffect {
  return {
    target,
    opacity: SETTINGS.opacity,
    stroke: {
      scratch: rasterizer.scratch,
      bounds: rasterizer.bounds,
      changes: rasterizer.takeChanges(),
    },
    tip: rasterizer.closingTip,
  }
}

function expectBytesEqual(actual: RasterSurface, expected: RasterSurface, label: string): void {
  const a = actual.ctx.getImageData(0, 0, actual.width, actual.height).data
  const e = expected.ctx.getImageData(0, 0, expected.width, expected.height).data
  if (a.length !== e.length) throw new Error(`${label}: sizes differ`)
  let differing = 0
  let first = -1
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== e[i]) {
      differing++
      if (first < 0) first = i
    }
  }
  if (differing > 0) {
    const pixel = Math.floor(first / 4)
    throw new Error(
      `${label}: ${differing} bytes differ, first at (${pixel % actual.width}, ${Math.floor(pixel / actual.width)}) ` +
        `channel ${first % 4}: ${a[first]} vs ${e[first]}`,
    )
  }
}

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function runBrushPreviewSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = (name: string, fn: () => void): void => {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }

  // Spans hidden, ramped and revealed mask columns.
  const strokePoints: Vector2[] = [
    { x: 12.4, y: 10.6 },
    { x: 30.25, y: 22.5 },
    { x: 41.7, y: 30.1 },
    { x: 60.3, y: 44.8 },
  ]

  for (const mode of MODES) {
    const target = brushTargetFor(mode, SPRITE_ID)

    assert(`${mode}: hover dab equals a released click`, () => {
      const content = makeContent()
      const mask = makeMask()
      const preview = createBrushPreview(content, mask)
      const at = { x: 33.37, y: 21.81 }
      preview.render(hoverEffect(target, content, mask, at))
      expectBytesEqual(preview.view, committedComposite(target, content, mask, [at]), 'hover')
      expectMaskView(target, preview, () => committedRaster(target, content, mask, [at]), 'hover')
    })

    assert(`${mode}: a moved hover dab restores where it was`, () => {
      const content = makeContent()
      const mask = makeMask()
      const preview = createBrushPreview(content, mask)
      preview.render(hoverEffect(target, content, mask, { x: 20.5, y: 12.2 }))
      const at = { x: 50.9, y: 40.4 }
      preview.render(hoverEffect(target, content, mask, at))
      expectBytesEqual(preview.view, committedComposite(target, content, mask, [at]), 'moved')
      expectMaskView(target, preview, () => committedRaster(target, content, mask, [at]), 'moved')
      preview.render(null)
      expectBytesEqual(preview.view, compositeThroughMask(content, mask), 'cleared')
      expectMaskView(target, preview, () => mask, 'cleared')
    })

    assert(`${mode}: stroke preview equals the released stroke`, () => {
      const content = makeContent()
      const mask = makeMask()
      const preview = createBrushPreview(content, mask)
      const first = strokePoints[0]!
      // Hovering first, then pressing: the hover dab gives way to the stroke.
      preview.render(hoverEffect(target, content, mask, first))
      const rasterizer = beginLocalStroke(
        target,
        SETTINGS,
        COLOR,
        rasterOf(target, content, mask),
        first,
      )
      preview.render(strokeEffect(target, rasterizer))
      for (const point of strokePoints.slice(1)) {
        rasterizer.addPoints([point])
        preview.render(strokeEffect(target, rasterizer))
      }
      expectBytesEqual(
        preview.view,
        committedComposite(target, content, mask, strokePoints),
        'stroke',
      )
      expectMaskView(
        target,
        preview,
        () => committedRaster(target, content, mask, strokePoints),
        'stroke',
      )
    })

    assert(`${mode}: an abandoned stroke leaves the sprite unchanged`, () => {
      const content = makeContent()
      const mask = makeMask()
      const preview = createBrushPreview(content, mask)
      const rasterizer = beginLocalStroke(
        target,
        SETTINGS,
        COLOR,
        rasterOf(target, content, mask),
        strokePoints[0]!,
      )
      rasterizer.addPoints(strokePoints.slice(1))
      preview.render(strokeEffect(target, rasterizer))
      preview.render(null)
      expectBytesEqual(preview.view, compositeThroughMask(content, mask), 'abandoned')
      expectMaskView(target, preview, () => mask, 'abandoned')
    })
  }

  assert('a press shows its dab at once, and the closing dab matches the release', () => {
    const content = makeContent()
    const mask = makeMask()
    const target = brushTargetFor('mask-reveal', SPRITE_ID)
    const start = { x: 30.4, y: 20.6 }
    const rasterizer = beginLocalStroke(target, SETTINGS, COLOR, mask, start)
    if (!rasterizer.bounds) throw new Error('the press must stamp its dab immediately')
    const preview = createBrushPreview(content, mask)
    preview.render(strokeEffect(target, rasterizer))
    // The pressed preview equals what hovering showed for a click there.
    const hover = createBrushPreview(content, mask)
    hover.render(hoverEffect(target, content, mask, start))
    expectBytesEqual(preview.view, hover.view, 'press vs hover')
    rasterizer.addPoints([{ x: 50.2, y: 20.6 }])
    preview.render(strokeEffect(target, rasterizer))
    const { after } = rasterizer.finish()
    expectBytesEqual(preview.view, compositeThroughMask(content, after), 'drag preview vs release')
  })

  assert('a stroke preview reaches the pointer and release commits the same', () => {
    // Hard 100 px brush: spacing 10 px. The pointer ends 7 px past the last
    // stamp (more than half a spacing): its dab is shown and committed.
    const mask = createRasterSurface(400, 400)
    const target = brushTargetFor('mask-reveal', SPRITE_ID)
    const settings: BrushSettings = { sizeRatio: 0.5, hardness: 1, opacity: 1 }
    const rasterizer = beginLocalStroke(target, settings, COLOR, mask, { x: 100, y: 200 })
    rasterizer.addPoints([{ x: 127, y: 200 }])
    if (!rasterizer.closingTip) throw new Error('7 px past the last stamp needs a closing dab')
    const content = createRasterSurface(400, 400)
    content.ctx.fillStyle = 'red'
    content.ctx.fillRect(0, 0, 400, 400)
    const preview = createBrushPreview(content, mask)
    preview.render({
      target,
      opacity: 1,
      stroke: {
        scratch: rasterizer.scratch,
        bounds: rasterizer.bounds,
        changes: rasterizer.takeChanges(),
      },
      tip: rasterizer.closingTip,
    })
    const { after } = rasterizer.finish()
    expectBytesEqual(preview.view, compositeThroughMask(content, after), 'closing dab')
    // Within a quarter spacing of the last stamp nothing is pending.
    const near = beginLocalStroke(target, settings, COLOR, mask, { x: 100, y: 200 })
    near.addPoints([{ x: 123, y: 200 }])
    if (near.closingTip) throw new Error('2.5 px of leftover path must not stamp')
  })

  assert('a stroke wiggling within one stamp spacing keeps what it swept', () => {
    // Hard 100 px brush: spacing 10 px. Back and forth between A and
    // B = A + 8 never gets one spacing away from a stamp in straight-line
    // distance, but travels far — stamps land up to B, so the swept range
    // stays painted, not only the dab around A.
    const mask = createRasterSurface(400, 400)
    const target = brushTargetFor('mask-reveal', SPRITE_ID)
    const settings: BrushSettings = { sizeRatio: 0.5, hardness: 1, opacity: 1 }
    const a = { x: 150, y: 200 }
    const b = { x: 158, y: 200 }
    const rasterizer = beginLocalStroke(target, settings, COLOR, mask, a)
    for (let i = 0; i < 6; i++) rasterizer.addPoints([b, a])
    const { after } = rasterizer.finish()
    // 106 px from A (outside its dab), 98 px from the stamp at B.
    const alpha = after.ctx.getImageData(256, 200, 1, 1).data[3] ?? 0
    if (alpha < 250) throw new Error(`swept edge alpha ${alpha}, expected revealed`)
  })

  assert('rebase recomputes the whole view from the new pixels', () => {
    const content = makeContent()
    const mask = makeMask()
    const preview = createBrushPreview(content, mask)
    const target = brushTargetFor('paint', SPRITE_ID)
    preview.render(hoverEffect(target, content, mask, { x: 30, y: 30 }))
    const nextMask = createRasterSurface(W, H)
    nextMask.ctx.fillStyle = 'white'
    nextMask.ctx.fillRect(0, 0, W, H)
    preview.rebase(content, nextMask)
    expectBytesEqual(preview.view, compositeThroughMask(content, nextMask), 'rebased')
    const at = { x: 10.5, y: 5.5 }
    preview.render(hoverEffect(target, content, nextMask, at))
    expectBytesEqual(
      preview.view,
      committedComposite(target, content, nextMask, [at]),
      'rendered after rebase',
    )
  })

  assert('switching to paint and rebasing leave no stale pixels in the mask picture', () => {
    const content = makeContent()
    const mask = makeMask()
    const preview = createBrushPreview(content, mask)
    const reveal = brushTargetFor('mask-reveal', SPRITE_ID)
    const paint = brushTargetFor('paint', SPRITE_ID)
    const at = { x: 20.5, y: 12.2 }
    preview.render(hoverEffect(reveal, content, mask, at))
    preview.render(hoverEffect(paint, content, mask, at))
    expectMaskView(reveal, preview, () => mask, 'after paint')
    expectBytesEqual(preview.view, committedComposite(paint, content, mask, [at]), 'paint')
    preview.render(hoverEffect(reveal, content, mask, at))
    const nextMask = committedRaster(reveal, content, mask, strokePoints)
    preview.rebase(content, nextMask)
    expectMaskView(reveal, preview, () => nextMask, 'rebased')
  })

  assert('a first hover beside the sprite already has the mask picture', () => {
    const content = makeContent()
    const mask = makeMask()
    const preview = createBrushPreview(content, mask)
    const target = brushTargetFor('mask-reveal', SPRITE_ID)
    preview.render(hoverEffect(target, content, mask, { x: -40, y: -40 }))
    expectMaskView(target, preview, () => mask, 'beside')
  })

  assert('a dab past the sprite edge clips without throwing', () => {
    const content = makeContent()
    const mask = makeMask()
    const preview = createBrushPreview(content, mask)
    const target = brushTargetFor('mask-hide', SPRITE_ID)
    const at = { x: W - 1.5, y: -3.25 }
    preview.render(hoverEffect(target, content, mask, at))
    expectBytesEqual(preview.view, committedComposite(target, content, mask, [at]), 'edge')
    preview.render(hoverEffect(target, content, mask, { x: -40, y: -40 }))
    expectBytesEqual(preview.view, compositeThroughMask(content, mask), 'fully outside')
  })

  return results
}
