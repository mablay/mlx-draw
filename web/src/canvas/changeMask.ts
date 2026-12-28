// canvas/changeMask.ts
//
// The redraw's change mask: how much each pixel of a single-sprite redraw
// may change (1 = completely, 0 = keep exactly). Built from the source
// sprite's alpha mask (the user's mask) at whatever resolution the caller
// works in: the extract for the submission, a reduced copy for the live
// tint. Widths are given in % and resolved against this resolution, so the
// preview and the submission agree.
// (@doc docs/frontend/redraw-change-mask.md)
//
//   change = extent × (1 − protect · core) × padding
//
// - extent: the user's mask, widened by grow (full strength) and fade (a
//   linear ramp down to 0), measured from the fully set region.
// - core: 1 deep inside the fully set region, falling to 0 at its edge over
//   the edge width; counts only when the interior is protected.
// - padding: the backend's border ramps (linear, multiplied in the corners).
//
// A redraw extended to fit its band (@doc docs/frontend/redraw-change-mask.md#extend-to-fit-band)
// works on the source's rect grown by transparent margins: the source's
// mask sits at the margins' offset inside the larger rect. The source
// itself is never resized.
//
// No store access: callers pass the sprite and the settings.

import { createRasterSurface } from '@/canvas/raster'
import type { CanvasSprite, RasterSurface, RedrawBand, SpriteMargins } from '@/types/canvas'

/** No extension: the source's own rect. */
export const NO_MARGINS: Readonly<SpriteMargins> = Object.freeze({
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
})

/** The largest margin an extension adds on a side, in sprite pixels. */
const EXTEND_MAX_MARGIN = 4096

/** The longest side of the reduced change mask the live tint and the fit margins use. */
const REDUCED_MAX_SIDE = 256

/** Alpha at or above this (of 255) counts as fully set: absorbs resample rounding. */
const FULL_ALPHA = 254

/** A built change mask at one resolution. */
export interface ChangeMask {
  readonly width: number
  readonly height: number
  /** Row-major, [0, 1]. */
  readonly values: Float32Array
  /** The strongest value anywhere. */
  readonly max: number
  /** True when the user's mask is fully set everywhere (a plain full-rect sprite). */
  readonly fullRect: boolean
  /**
   * Pixels (at this resolution) the band would need beyond each side of the
   * rect to end inside it; all zero when it fits. The band is clipped at the
   * rect wherever a side is positive.
   */
  readonly margins: { left: number; top: number; right: number; bottom: number }
  /**
   * Replace and Expand: the strip of kept picture beside the area, row-major
   * [0, 1] (@doc docs/backend/replace.md#the-strip). Absent for Refine and Blend.
   */
  readonly strip?: Float32Array
}

/** Whether a redraw with `mask` can change pixel `i`: the mask itself or its strip. */
export function changesPixel(mask: ChangeMask, i: number): boolean {
  return (mask.values[i] ?? 0) > 0 || (mask.strip?.[i] ?? 0) > 0
}

/** Whether the band is cut off by the rect on any side. */
export function isBandClipped(mask: ChangeMask): boolean {
  const m = mask.margins
  return m.left > 0 || m.top > 0 || m.right > 0 || m.bottom > 0
}

/**
 * The band settings at which a redraw changes nothing about today's
 * behavior: no grow, no fade, interior included.
 */
export function isPlainBand(band: RedrawBand): boolean {
  return band.grow <= 0 && band.fade <= 0 && !band.protect
}

/** The size, in the source's own pixels, of its rect with signed `margins` applied. */
export function extendedSize(
  source: CanvasSprite,
  margins: SpriteMargins = NO_MARGINS,
): { width: number; height: number } {
  return {
    width: source.content.width + margins.left + margins.right,
    height: source.content.height + margins.top + margins.bottom,
  }
}

/**
 * Draw the source's alpha mask into `target` (cleared first), resampled
 * so the source's rect with signed `margins` applied fills the target: the
 * mask lands at the margins' offset, area outside the source's rect stays
 * transparent and mask outside the target is cut off. The redraw's change
 * mask and its result sprite both receive the mask this way. `mask`
 * replaces the source's own mask: another surface of the source's size, such
 * as its Replace area.
 */
export function drawSourceMask(
  target: RasterSurface,
  source: CanvasSprite,
  margins: SpriteMargins = NO_MARGINS,
  mask: RasterSurface = source.mask,
): void {
  const full = extendedSize(source, margins)
  const sx = target.width / full.width
  const sy = target.height / full.height
  target.ctx.clearRect(0, 0, target.width, target.height)
  target.ctx.drawImage(
    mask.canvas,
    margins.left * sx,
    margins.top * sy,
    source.content.width * sx,
    source.content.height * sy,
  )
}

/**
 * The change mask of a single-sprite redraw of `source`, at `width`×`height`
 * (the extract's size for a submission, smaller for the live tint), over
 * the source's rect grown by `margins`. The source's alpha mask is
 * resampled to that size exactly as the redraw's result sprite receives it.
 */
export function spriteChangeMask(
  source: CanvasSprite,
  width: number,
  height: number,
  band: RedrawBand,
  paddingPercent: number,
  margins: SpriteMargins = NO_MARGINS,
): ChangeMask {
  const user = createRasterSurface(width, height)
  drawSourceMask(user, source, margins)
  const rgba = user.ctx.getImageData(0, 0, width, height).data
  return buildChangeMask(userMaskFromRgba(rgba), width, height, band, paddingPercent)
}

/** A change mask on a reduced copy, with the source pixels one mask pixel covers. */
export interface ReducedChangeMask {
  mask: ChangeMask
  /** Source pixels per mask pixel, horizontally and vertically. */
  sx: number
  sy: number
}

/**
 * `spriteChangeMask` on a copy reduced to at most `REDUCED_MAX_SIDE` on its
 * longest side: fast enough to follow the controls live.
 */
export function reducedChangeMask(
  source: CanvasSprite,
  band: RedrawBand,
  paddingPercent: number,
  margins: SpriteMargins = NO_MARGINS,
): ReducedChangeMask {
  const full = extendedSize(source, margins)
  const scale = Math.min(1, REDUCED_MAX_SIDE / Math.max(full.width, full.height))
  const width = Math.max(1, Math.round(full.width * scale))
  const height = Math.max(1, Math.round(full.height * scale))
  const mask = spriteChangeMask(source, width, height, band, paddingPercent, margins)
  return { mask, sx: full.width / width, sy: full.height / height }
}

/**
 * The margins, in the source's own pixels, that let the band fit inside
 * the source's rect, or null when it already fits. Read from the reduced
 * mask, with one reduced pixel of slack on each clipped side to absorb
 * the reduction's rounding, and clamped to `EXTEND_MAX_MARGIN`. The panel's
 * Extend and the submission share it, so both extend by the same margins.
 */
export function bandFitMargins(
  source: CanvasSprite,
  band: RedrawBand,
  paddingPercent: number,
): SpriteMargins | null {
  const { mask, sx, sy } = reducedChangeMask(source, band, paddingPercent)
  if (!isBandClipped(mask)) return null
  const m = mask.margins
  const side = (v: number, s: number) =>
    v > 0 ? Math.min(EXTEND_MAX_MARGIN, Math.ceil((v + 1) * s)) : 0
  return {
    left: side(m.left, sx),
    top: side(m.top, sy),
    right: side(m.right, sx),
    bottom: side(m.bottom, sy),
  }
}

/**
 * The change mask as a real-alpha surface (white, alpha = value): the
 * upload's format (the backend reads an alpha-bearing mask PNG's alpha) and
 * Refine's tint.
 */
export function changeMaskSurface(mask: ChangeMask): RasterSurface {
  return alphaSurface(mask.width, mask.height, (i) => mask.values[i] ?? 0)
}

/** The mask's strip in the upload's format, or null when it has none. */
export function stripSurface(mask: ChangeMask): RasterSurface | null {
  const { strip } = mask
  if (!strip?.some((v) => v > 0)) return null
  return alphaSurface(mask.width, mask.height, (i) => strip[i] ?? 0)
}

/** The strip's tint at its strongest, relative to the area drawn anew. */
const STRIP_TINT = 0.4

/**
 * The live tint's source: the change mask, with its strip fainter beside it
 * and fading out as the strip's paste weight does.
 */
export function changeTintSurface(mask: ChangeMask): RasterSurface {
  return alphaSurface(mask.width, mask.height, (i) =>
    Math.max(mask.values[i] ?? 0, STRIP_TINT * Math.min(1, 2 * (mask.strip?.[i] ?? 0))),
  )
}

/** A white real-alpha surface with `valueAt(i)` as each pixel's alpha. */
function alphaSurface(
  width: number,
  height: number,
  valueAt: (i: number) => number,
): RasterSurface {
  const surface = createRasterSurface(width, height)
  const image = surface.ctx.createImageData(width, height)
  const data = image.data
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 255
    data[i * 4 + 1] = 255
    data[i * 4 + 2] = 255
    data[i * 4 + 3] = Math.round(valueAt(i) * 255)
  }
  surface.ctx.putImageData(image, 0, 0)
  surface.markDirty()
  return surface
}

/**
 * Raise `target`'s alpha to at least `mask`'s per pixel, in place (same
 * size): the redraw's result sprite shows the source's object plus the
 * band (@doc docs/frontend/redraw-change-mask.md#the-result-sprite).
 */
export function raiseAlphaTo(target: RasterSurface, mask: ChangeMask): void {
  const image = target.ctx.getImageData(0, 0, target.width, target.height)
  const data = image.data
  for (let i = 0; i < mask.values.length; i++) {
    const a = Math.round((mask.values[i] ?? 0) * 255)
    if (a > (data[i * 4 + 3] ?? 0)) {
      data[i * 4] = 255
      data[i * 4 + 1] = 255
      data[i * 4 + 2] = 255
      data[i * 4 + 3] = a
    }
  }
  target.ctx.putImageData(image, 0, 0)
  target.markDirty()
}

/**
 * Raise `target`'s alpha to 1 wherever `mask` or its strip is above 0, in
 * place (same size): the result sprite of a Replace or Blend redraw is
 * opaque over everything the redraw can change, because the backend already blended the new pixels
 * into the old ones by the mask value
 * (@doc docs/backend/replace.md#reading-the-change-mask); a soft alpha would
 * apply that fade a second time.
 */
export function raiseAlphaToOpaqueWhereChanged(target: RasterSurface, mask: ChangeMask): void {
  const image = target.ctx.getImageData(0, 0, target.width, target.height)
  const data = image.data
  for (let i = 0; i < mask.values.length; i++) {
    if (!changesPixel(mask, i)) continue
    data[i * 4] = 255
    data[i * 4 + 1] = 255
    data[i * 4 + 2] = 255
    data[i * 4 + 3] = 255
  }
  target.ctx.putImageData(image, 0, 0)
  target.markDirty()
}

/**
 * The alpha channel of `surface` inside `rect` (the whole surface by
 * default) as row-major [0, 1] values: the user mask `buildChangeMask`
 * takes, for a mask held as a real-alpha surface.
 */
export function surfaceUserMask(
  surface: RasterSurface,
  rect: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: surface.width,
    height: surface.height,
  },
): Float32Array {
  const rgba = surface.ctx.getImageData(rect.x, rect.y, rect.width, rect.height).data
  return userMaskFromRgba(rgba)
}

/** An RGBA pixel buffer's alpha channel as row-major [0, 1] values. */
function userMaskFromRgba(rgba: Uint8ClampedArray): Float32Array {
  const n = rgba.length >> 2
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = (rgba[i * 4 + 3] ?? 0) / 255
  return out
}

/**
 * Build the change mask from `user` (row-major [0, 1], `width`×`height`).
 * Widths are % of the fully set region's longer side; padding is % of the
 * shorter side of this resolution, like the backend's redraw feather.
 * No band forms when the user's mask is nowhere fully set: the mask is
 * used as painted, times padding.
 */
export function buildChangeMask(
  user: Float32Array,
  width: number,
  height: number,
  band: RedrawBand,
  paddingPercent: number,
): ChangeMask {
  const n = width * height
  const full = new Uint8Array(n)
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  let fullCount = 0
  const fullThreshold = FULL_ALPHA / 255
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if ((user[i] ?? 0) >= fullThreshold) {
        full[i] = 1
        fullCount++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  const values = new Float32Array(n)
  const margins = { left: 0, top: 0, right: 0, bottom: 0 }
  if (fullCount === 0) {
    for (let i = 0; i < n; i++) values[i] = user[i] ?? 0
  } else {
    const longer = Math.max(maxX - minX + 1, maxY - minY + 1)
    const grow = (Math.max(0, band.grow) / 100) * longer
    const fade = (Math.max(0, band.fade) / 100) * longer
    const edge = (Math.max(0, band.edge) / 100) * longer

    // extent: max(user, ramp of the distance to the fully set region)
    const reach = grow + fade
    if (reach > 0) {
      const dOut = distanceTo(full, 1, width, height)
      for (let i = 0; i < n; i++) {
        const d = dOut[i] ?? 0
        let ramp = 0
        if (d <= grow) ramp = 1
        else if (d < reach) ramp = 1 - (d - grow) / fade
        values[i] = Math.max(user[i] ?? 0, ramp)
      }
      margins.left = Math.max(0, Math.ceil(reach - minX))
      margins.top = Math.max(0, Math.ceil(reach - minY))
      margins.right = Math.max(0, Math.ceil(reach - (width - 1 - maxX)))
      margins.bottom = Math.max(0, Math.ceil(reach - (height - 1 - maxY)))
    } else {
      for (let i = 0; i < n; i++) values[i] = user[i] ?? 0
    }

    // protected core: 1 − core is the inward ramp up to the real edge
    if (band.protect) {
      const dIn = edge > 0 ? distanceTo(full, 0, width, height) : null
      for (let i = 0; i < n; i++) {
        if (!full[i]) continue
        const core = dIn ? Math.min(1, (dIn[i] ?? 0) / edge) : 1
        values[i] = (values[i] ?? 0) * (1 - core)
      }
    }
  }

  applyPadding(values, width, height, paddingPx(paddingPercent, width, height))

  let max = 0
  for (let i = 0; i < n; i++) if ((values[i] ?? 0) > max) max = values[i] ?? 0
  return { width, height, values, max, fullRect: fullCount === n, margins }
}

/** The redraw padding in pixels: `percent` of the shorter side (the backend's feather). */
export function paddingPx(percent: number, width: number, height: number): number {
  return Math.max(0, Math.round((percent / 100) * Math.min(width, height)))
}

/**
 * The backend's border ramps, in place: pixel k from an edge (0-based) is
 * scaled by (k + 1) / padding, multiplied where ramps overlap.
 */
function applyPadding(values: Float32Array, width: number, height: number, pad: number): void {
  if (pad <= 0) return
  const padX = Math.min(pad, width)
  const padY = Math.min(pad, height)
  const colRate = new Float32Array(width).fill(1)
  const rowRate = new Float32Array(height).fill(1)
  for (let k = 0; k < padX; k++) {
    colRate[k] = (colRate[k] ?? 1) * ((k + 1) / padX)
    colRate[width - 1 - k] = (colRate[width - 1 - k] ?? 1) * ((k + 1) / padX)
  }
  for (let k = 0; k < padY; k++) {
    rowRate[k] = (rowRate[k] ?? 1) * ((k + 1) / padY)
    rowRate[height - 1 - k] = (rowRate[height - 1 - k] ?? 1) * ((k + 1) / padY)
  }
  for (let y = 0; y < height; y++) {
    const ry = rowRate[y] ?? 1
    const row = y * width
    for (let x = 0; x < width; x++) {
      values[row + x] = (values[row + x] ?? 0) * ry * (colRate[x] ?? 1)
    }
  }
}

/**
 * Exact Euclidean distance (in pixels, between pixel centres) from every
 * pixel to the nearest pixel whose `flags` value equals `target`; 0 on
 * those pixels. Two separable passes of the lower-envelope transform
 * (Felzenszwalb and Huttenlocher). Pixels with no target anywhere get
 * Infinity.
 */
export function distanceTo(
  flags: Uint8Array,
  target: 0 | 1,
  width: number,
  height: number,
): Float32Array {
  const INF = 1e20
  const grid = new Float64Array(width * height)
  for (let i = 0; i < grid.length; i++) grid[i] = flags[i] === target ? 0 : INF
  const size = Math.max(width, height)
  const f = new Float64Array(size)
  const d = new Float64Array(size)
  const v = new Int32Array(size)
  const z = new Float64Array(size + 1)
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x] ?? INF
    envelope(f, height, d, v, z)
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y] ?? INF
  }
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) f[x] = grid[row + x] ?? INF
    envelope(f, width, d, v, z)
    for (let x = 0; x < width; x++) grid[row + x] = d[x] ?? INF
  }
  const out = new Float32Array(width * height)
  for (let i = 0; i < out.length; i++) {
    const sq = grid[i] ?? INF
    out[i] = sq >= INF / 2 ? Infinity : Math.sqrt(sq)
  }
  return out
}

/** 1-D squared-distance transform of `f[0..n)` into `d` (scratch `v`, `z`). */
function envelope(
  f: Float64Array,
  n: number,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0
  v[0] = 0
  z[0] = -Infinity
  z[1] = Infinity
  for (let q = 1; q < n; q++) {
    const fq = (f[q] ?? 0) + q * q
    const sep = (p: number) => (fq - ((f[p] ?? 0) + p * p)) / (2 * q - 2 * p)
    // z[0] is −∞ and every separation is finite, so k never drops below 0.
    let s = sep(v[k] ?? 0)
    while (s <= (z[k] ?? -Infinity)) {
      k--
      s = sep(v[k] ?? 0)
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = Infinity
  }
  k = 0
  for (let q = 0; q < n; q++) {
    while ((z[k + 1] ?? Infinity) < q) k++
    const p = v[k] ?? 0
    d[q] = (q - p) * (q - p) + (f[p] ?? 0)
  }
}
