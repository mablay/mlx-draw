// canvas/expandPlan.ts
//
// The render geometry of an Expand: from a sprite's size and the frame's
// extension per side (negative where the frame crops into the sprite), the frame `T`, the uniform render scale, the render
// size on the size contract's grid, the render rect around the sprite, the
// window of render pixels the result keeps, the readout and the warnings,
// or a refusal. Pure: no store access, so the panel, the canvas readout,
// availability and the submission agree by construction.
// (@doc docs/frontend/expand.md#render-geometry, @doc docs/backend/size-contract.md)
//
// Round up, cut the surplus:
//
// - the render keeps about one megapixel with one uniform scale `s`
//   (render pixels per sprite pixel), never a different scale per axis;
// - an axis no side extends (cropped or not) lands exactly on the 64 px grid, so it
//   gets no surplus: with only one axis extended, `s` is chosen so the
//   other axis's render length is a whole number of grid steps;
// - each extended axis's render length is rounded up to the grid; the
//   surplus (under one grid step) goes to that axis's cropped side first,
//   up to the crop's depth, where it shows more of the picture; the rest
//   goes to the extended sides, split in proportion to their extensions, so
//   no new area opens on a side the user did not extend;
// - when rounding up puts the area more than half a grid step above one
//   megapixel (the area of a 1056 px square), `s` is lowered until it does
//   not;
// - the kept window is every render pixel `T` touches; the share of a
//   window pixel lying beyond `T` is reported per side, for the result's
//   mask to clear.
//
// A frame whose render would have a shorter side under 256 px (about 16:1)
// is refused as too narrow; so are a frame that extends no side and one
// that keeps less than 64 sprite px of the picture on an axis.

import { ALIGNMENT, isValidDims, type Dimensions } from '@/backend/sizes'
import type { SpriteMargins } from '@/types/canvas'

const MP = 1024 * 1024

/** The area every Expand render aims at, as every render the app makes. */
const TARGET_AREA = MP

/** The largest render area: half a grid step above one megapixel, a 1056 px square. */
export const MAX_RENDER_AREA = (1024 + ALIGNMENT / 2) ** 2

/** A render whose shorter side would fall below this is refused (render px). */
export const MIN_RENDER_SIDE = 256

/** The least of the picture a frame keeps per axis (sprite px); a smaller sprite is kept whole. */
const MIN_KEPT_SIDE = 64

/** Below this detail (render px per sprite px) the panel warns of a softer new area. */
export const LOW_DETAIL_THRESHOLD = 0.5

/** Beyond this aspect (long side over short side) the panel warns of a cramped frame. */
export const NARROW_FRAME_ASPECT = 3

/** Absorbs floating-point error when a length lands on a pixel or grid boundary. */
const EPSILON = 1e-6

/** Why a frame cannot be planned. */
export type ExpandRefusal = 'no-extension' | 'no-picture' | 'too-narrow'

/** A soft warning about a frame that can be planned. */
export type ExpandWarning = 'low-detail' | 'narrow-frame'

/** A rect in render pixels, integer-aligned. */
interface RenderWindow {
  x: number
  y: number
  width: number
  height: number
}

/** What the panel and the canvas label show for a frame. */
interface ExpandReadout {
  /** The frame's size in the sprite's pixels. */
  width: number
  height: number
  /** The length added (cropped when negative) per side, in % of the sprite's size on that axis. */
  changedPercent: SpriteMargins
  /** The new area's detail relative to the sprite's own: `min(s, 1)`. */
  detail: number
}

export interface ExpandPlan {
  /** The extension the plan was made for, as integers; negative sides crop into the sprite. */
  extension: SpriteMargins
  /** Render pixels per sprite pixel, the same on both axes. */
  scale: number
  /** The render's size: on the 64 px grid, inside the size contract. */
  render: Dimensions
  /**
   * The render rect around the sprite's rect, in the sprite's pixels: the
   * extension plus the surplus, which cropped sides receive first (they
   * stay inside the sprite) and extended sides after them. The extract covers this rect at `render` size.
   */
  renderMargins: SpriteMargins
  /** Every render pixel the frame touches: the part of the render the result keeps. */
  window: RenderWindow
  /**
   * Per side, the share (0 to under 1) of the window's outermost row or
   * column of pixels that lies beyond the frame, to clear in the result's
   * mask.
   */
  windowClear: SpriteMargins
  readout: ExpandReadout
  warnings: ExpandWarning[]
}

export type ExpandPlanResult = { ok: true; plan: ExpandPlan } | { ok: false; reason: ExpandRefusal }

/** A side as an integer; anything not finite counts as 0. */
function sanitizeSide(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0
  return Math.round(value) + 0 // never -0
}

/** An extension as the frame holds it: every side an integer, missing sides 0. */
export function sanitizeExtension(extension: Partial<SpriteMargins>): SpriteMargins {
  return {
    left: sanitizeSide(extension.left),
    top: sanitizeSide(extension.top),
    right: sanitizeSide(extension.right),
    bottom: sanitizeSide(extension.bottom),
  }
}

/** How much of a sprite's `length` px a frame has to keep on that axis. */
function minKept(length: number): number {
  return Math.min(length, MIN_KEPT_SIDE)
}

/**
 * One side of a frame held at the deepest crop that still keeps enough of
 * the picture: `length` is the sprite's size on the side's axis, `opposite`
 * the extension of the side across from it.
 */
export function clampCrop(side: number, opposite: number, length: number): number {
  return Math.max(side, minKept(length) - length - Math.min(0, opposite))
}

/** `length` rounded up to the grid, at least one step. */
function ceilToGrid(length: number): number {
  return Math.max(1, Math.ceil(length / ALIGNMENT - EPSILON)) * ALIGNMENT
}

/** Whether a render of `width × height` stays within the area budget. */
function withinBudget(width: number, height: number): boolean {
  return width * height <= MAX_RENDER_AREA
}

/** The scale and render size for a frame of `tw × th` sprite px. */
function fitRender(
  tw: number,
  th: number,
  extendedX: boolean,
  extendedY: boolean,
): { scale: number; width: number; height: number } {
  const s0 = Math.sqrt(TARGET_AREA / (tw * th))
  if (!extendedX || !extendedY) {
    // One axis extended: the other (`fixed`) lands on the grid exactly.
    const fixed = extendedX ? th : tw
    const free = extendedX ? tw : th
    let units = Math.max(1, Math.round((fixed * s0) / ALIGNMENT))
    for (;;) {
      const scale = (units * ALIGNMENT) / fixed
      const fixedSide = units * ALIGNMENT
      const freeSide = ceilToGrid(free * scale)
      const lower = units - 1
      const lowerFits =
        lower >= 1 &&
        lower * ALIGNMENT >= MIN_RENDER_SIDE &&
        ceilToGrid(free * ((lower * ALIGNMENT) / fixed)) >= MIN_RENDER_SIDE
      const [width, height] = extendedX ? [freeSide, fixedSide] : [fixedSide, freeSide]
      if (withinBudget(width, height) || !lowerFits) return { scale, width, height }
      units = lower
    }
  }
  let scale = s0
  for (;;) {
    const width = ceilToGrid(tw * scale)
    const height = ceilToGrid(th * scale)
    if (withinBudget(width, height)) return { scale, width, height }
    // The largest lower scale at which one side drops a grid step, never
    // taking a side below the narrowest render.
    const candidates = [
      width - ALIGNMENT >= MIN_RENDER_SIDE ? (width - ALIGNMENT) / tw : 0,
      height - ALIGNMENT >= MIN_RENDER_SIDE ? (height - ALIGNMENT) / th : 0,
    ]
    const next = Math.max(...candidates)
    if (!(next > 0) || next >= scale) return { scale, width, height }
    scale = next
  }
}

/**
 * One axis of the plan: the surplus split over the axis's two sides, and
 * the window over the frame's span in render px.
 */
function planAxis(
  frameLength: number,
  renderLength: number,
  scale: number,
  before: number,
  after: number,
): {
  surplusBefore: number
  surplusAfter: number
  windowStart: number
  windowLength: number
  clearBefore: number
  clearAfter: number
} {
  const extendedBefore = Math.max(0, before)
  const extendedAfter = Math.max(0, after)
  const extended = extendedBefore + extendedAfter
  const surplus = extended > 0 ? Math.max(0, renderLength - frameLength * scale) : 0
  // With a side extended, at most the other one is cropped.
  const cropBefore = Math.min(surplus, Math.max(0, -before) * scale)
  const cropAfter = Math.min(surplus, Math.max(0, -after) * scale)
  const rest = surplus - cropBefore - cropAfter
  const surplusBefore = cropBefore + (extended > 0 ? (rest * extendedBefore) / extended : 0)
  const surplusAfter = cropAfter + (extended > 0 ? (rest * extendedAfter) / extended : 0)
  if (extended === 0) {
    return {
      surplusBefore,
      surplusAfter,
      windowStart: 0,
      windowLength: renderLength,
      clearBefore: 0,
      clearAfter: 0,
    }
  }
  const start = surplusBefore
  const end = Math.min(renderLength, start + frameLength * scale)
  const windowStart = Math.max(0, Math.floor(start + EPSILON))
  const windowEnd = Math.min(renderLength, Math.ceil(end - EPSILON))
  const clearBefore = start - windowStart < EPSILON ? 0 : start - windowStart
  const clearAfter = windowEnd - end < EPSILON ? 0 : windowEnd - end
  return {
    surplusBefore,
    surplusAfter,
    windowStart,
    windowLength: windowEnd - windowStart,
    clearBefore,
    clearAfter,
  }
}

/**
 * The render plan for expanding a `spriteWidth × spriteHeight` sprite by
 * `extension` (sprite px per side, negative to crop; sanitized to integers),
 * or the reason it cannot be planned.
 */
export function planExpand(
  spriteWidth: number,
  spriteHeight: number,
  extension: Partial<SpriteMargins>,
): ExpandPlanResult {
  const e = sanitizeExtension(extension)
  const extendedX = e.left > 0 || e.right > 0
  const extendedY = e.top > 0 || e.bottom > 0
  if (!(spriteWidth > 0) || !(spriteHeight > 0) || (!extendedX && !extendedY)) {
    return { ok: false, reason: 'no-extension' }
  }
  const keptX = spriteWidth + Math.min(0, e.left) + Math.min(0, e.right)
  const keptY = spriteHeight + Math.min(0, e.top) + Math.min(0, e.bottom)
  if (keptX < minKept(spriteWidth) || keptY < minKept(spriteHeight)) {
    return { ok: false, reason: 'no-picture' }
  }
  const tw = spriteWidth + e.left + e.right
  const th = spriteHeight + e.top + e.bottom
  // The narrowest frame the target area can render.
  if (Math.min(tw, th) * Math.sqrt(TARGET_AREA / (tw * th)) < MIN_RENDER_SIDE - EPSILON) {
    return { ok: false, reason: 'too-narrow' }
  }
  const { scale, width, height } = fitRender(tw, th, extendedX, extendedY)
  if (Math.min(width, height) < MIN_RENDER_SIDE || !isValidDims(width, height)) {
    return { ok: false, reason: 'too-narrow' }
  }
  const x = planAxis(tw, width, scale, e.left, e.right)
  const y = planAxis(th, height, scale, e.top, e.bottom)
  const detail = Math.min(scale, 1)
  const warnings: ExpandWarning[] = []
  if (detail < LOW_DETAIL_THRESHOLD) warnings.push('low-detail')
  if (Math.max(tw / th, th / tw) > NARROW_FRAME_ASPECT) warnings.push('narrow-frame')
  return {
    ok: true,
    plan: {
      extension: e,
      scale,
      render: { width, height },
      renderMargins: {
        left: e.left + x.surplusBefore / scale,
        top: e.top + y.surplusBefore / scale,
        right: e.right + x.surplusAfter / scale,
        bottom: e.bottom + y.surplusAfter / scale,
      },
      window: { x: x.windowStart, y: y.windowStart, width: x.windowLength, height: y.windowLength },
      windowClear: {
        left: x.clearBefore,
        top: y.clearBefore,
        right: x.clearAfter,
        bottom: y.clearAfter,
      },
      readout: {
        width: tw,
        height: th,
        changedPercent: {
          left: (e.left / spriteWidth) * 100,
          top: (e.top / spriteHeight) * 100,
          right: (e.right / spriteWidth) * 100,
          bottom: (e.bottom / spriteHeight) * 100,
        },
        detail,
      },
      warnings,
    },
  }
}

/** The user-facing reason a frame is refused, as the panel and a refused action show it. */
export function expandRefusalMessage(reason: ExpandRefusal): string {
  switch (reason) {
    case 'no-extension':
      return 'Drag an edge of the frame outward'
    case 'no-picture':
      return 'Keep more of the picture inside the frame'
    case 'too-narrow':
      return 'This frame is too narrow to render'
  }
}

/** The panel's hint-line text for a warning; never blocking. */
export function expandWarningMessage(warning: ExpandWarning): string {
  switch (warning) {
    case 'low-detail':
      return 'The new area will be noticeably softer than the sprite. A smaller frame keeps more detail.'
    case 'narrow-frame':
      return 'Long, narrow frames cramp the content. Extending the other axis too helps.'
  }
}

/** The panel's hint-line text while the frame adds no area yet. */
export const EXPAND_ZERO_FRAME_HINT =
  "Drag the frame's edges outward to add new area, or inward to leave part of the picture out. Lay out the final frame in one go: one large expansion gives better results than several small ones."
