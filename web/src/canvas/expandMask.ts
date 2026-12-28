// canvas/expandMask.ts
//
// The hole, the change mask and the fill of an Expand, from the flattened
// scene over the planned render rect (the extract, in the source sprite's
// own frame, at the planner's render size). The backend reads the mask as
// is: every pixel above 0 is drawn anew, the value is the paste weight
// (@doc docs/backend/replace.md#reading-the-change-mask,
// @doc docs/frontend/expand.md#context-hole-and-fill).
//
// - The hole is every render pixel whose flattened alpha is below 0.999: a
//   soft fringe or a transparent corner of a rotated picture counts as
//   hole, so no transparency stays outside it. Other sprites reaching into
//   the new area are picture: kept, and drawn around.
// - The hole is extended to every 8 x 8 block of render pixels it touches
//   (the sampler redraws the mask once per block), so it reaches at most
//   7 px into the picture and the picture is never redrawn beyond that.
// - Its value is `clamp(d / 4, 1/255, 1)`, `d` the distance in render
//   pixels to the nearest pixel outside the hole: a 4 px fade at the
//   hole's inner edge. The render's outer border does not count as
//   outside, so the fade sits only where the hole meets the picture.
//   Outside the hole the value is 0.
// - The strip of kept picture beside the hole
//   (@doc docs/backend/replace.md#the-strip) runs only along the source
//   rect's straight edges, inside that rect: not around a cut-out's outline
//   and not into other sprites that reach into the new area. It is an
//   eighth of the picture's shorter side wide, in whole blocks, at most the
//   full strip width.
// - The extract sent never contains transparency (transparent pixels
//   arrive black, and the model continues black): it is composited over a
//   row-mean fill. Across the left and right edges of the source's rect,
//   each row is filled with the alpha-weighted mean of its outermost 32
//   known pixels; then across the top and bottom edges of that wider band,
//   each column the same way, so corners continue the side strips. Pixels
//   inside the source's rect that are not opaque (a cut-out's
//   surroundings) get an alpha-weighted fill from their nearest known
//   pixels. The whole fill is blurred by 8 render pixels.
//
// A reduced build (at most 256 px on the long side) gives the same hole for
// the live tint and for availability; its block grid and fade keep their
// render-pixel meaning. With no hole at all the Expand is refused.
//
// No store access: callers pass the document and the plan.

import { distanceTo, type ChangeMask } from '@/canvas/changeMask'
import { STRIP_PX, stripBeside } from '@/canvas/edgeStrip'
import type { ExpandPlan } from '@/canvas/expandPlan'
import { createRasterSurface } from '@/canvas/raster'
import { extractFlattenedClipSized } from '@/canvas/render'
import type { Document, RasterSurface, SpriteId } from '@/types/canvas'

/** Flattened alpha (of 1) below this is hole. */
const HOLE_BELOW = 0.999
/** The sampler's block, in render pixels: the hole covers whole blocks. */
const BLOCK = 8
/** The fade at the hole's inner edge, in render pixels. */
const FADE_PX = 4
/** The smallest value a hole pixel gets, so every hole pixel is drawn anew. */
const MIN_VALUE = 1 / 255
/** The strip's width as a share of the picture's shorter side. */
const STRIP_SHARE = 1 / 8
/** How far from the picture the hole beyond its rect still starts a strip, in render pixels. */
const STRIP_GAP_PX = 2 * BLOCK
/** How many known pixels next to an edge each fill row or column averages. */
const EDGE_PIXELS = 32
/** The fill's blur, in render pixels (standard deviation). */
const FILL_BLUR = 8
/** The three box widths that together approximate that blur. */
const FILL_BOXES = gaussBoxes(FILL_BLUR, 3)
/** The fill colour when the extract holds no known pixel at all. */
const NEUTRAL = 0.5
/** The longest side of the reduced build the live tint and availability use. */
const REDUCED_MAX_SIDE = 256
/** Absorbs floating-point error at pixel and block boundaries. */
const EPSILON = 1e-6

/** Why an Expand has no hole to draw. */
export type ExpandHoleRefusal =
  /** The new frame is already covered by the picture. */
  'no-hole'

/** The user-facing reason an Expand has no hole, shared by every caller that refuses. */
export function expandHoleRefusalMessage(reason: ExpandHoleRefusal): string {
  switch (reason) {
    case 'no-hole':
      return 'The new frame is already covered by the picture'
  }
}

/** A rect in pixel-edge coordinates. */
interface PixelRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** Render pixels per pixel of a build, per axis (1 at render size). */
interface BuildScale {
  x: number
  y: number
}

/** A built hole, or why there is none. */
type ExpandMaskResult = { ok: true; mask: ChangeMask } | { ok: false; reason: ExpandHoleRefusal }

/**
 * The change mask of an Expand from the extract's pixels (`rgba`,
 * `width`×`height`, as `getImageData` returns them): the hole where the
 * alpha is below 0.999, extended to whole 8 x 8 render blocks, valued
 * `clamp(d / 4, 1/255, 1)` with `d` the render-pixel distance to the
 * nearest pixel outside the hole; 0 elsewhere. `scale` is render pixels per
 * pixel of `rgba` (1 at render size; larger for the reduced build), which
 * keeps the block grid and the fade in render pixels. Refused when nothing
 * is hole.
 */
export function buildExpandMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  scale: BuildScale = { x: 1, y: 1 },
): ExpandMaskResult {
  const n = width * height
  const raw = new Uint8Array(n)
  let any = false
  for (let i = 0; i < n; i++) {
    if ((rgba[i * 4 + 3] ?? 0) / 255 < HOLE_BELOW) {
      raw[i] = 1
      any = true
    }
  }
  if (!any) return { ok: false, reason: 'no-hole' }

  // The block span each build pixel overlaps, per axis, in render blocks.
  const cols = blockSpans(width, scale.x)
  const rows = blockSpans(height, scale.y)
  const blocksX = (cols.hi[width - 1] ?? 0) + 1
  const blocksY = (rows.hi[height - 1] ?? 0) + 1
  const blocks = new Uint8Array(blocksX * blocksY)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!raw[y * width + x]) continue
      for (let by = rows.lo[y] ?? 0; by <= (rows.hi[y] ?? 0); by++) {
        for (let bx = cols.lo[x] ?? 0; bx <= (cols.hi[x] ?? 0); bx++) blocks[by * blocksX + bx] = 1
      }
    }
  }
  const hole = new Uint8Array(n)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let set = 0
      for (let by = rows.lo[y] ?? 0; by <= (rows.hi[y] ?? 0) && !set; by++) {
        for (let bx = cols.lo[x] ?? 0; bx <= (cols.hi[x] ?? 0); bx++) {
          if (blocks[by * blocksX + bx]) {
            set = 1
            break
          }
        }
      }
      hole[y * width + x] = set
    }
  }

  // Distances stay inside the build: the outer border is not outside.
  const distance = distanceTo(hole, 0, width, height)
  const renderPerPixel = (scale.x + scale.y) / 2
  const values = new Float32Array(n)
  let max = 0
  for (let i = 0; i < n; i++) {
    if (!hole[i]) continue
    const d = (distance[i] ?? Infinity) * renderPerPixel
    const value = Math.min(1, Math.max(MIN_VALUE, d / FADE_PX))
    values[i] = value
    if (value > max) max = value
  }
  return {
    ok: true,
    mask: {
      width,
      height,
      values,
      max,
      fullRect: false,
      margins: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  }
}

/**
 * `mask` with the strip along the straight edges of `source` (the source
 * sprite's rect in render pixels, not rounded; it may reach past the
 * render). The strip
 * starts from the hole beyond the rect where it meets the picture, and
 * runs only into the rect.
 */
export function withExpandStrip(
  mask: ChangeMask,
  source: PixelRect,
  scale: BuildScale = { x: 1, y: 1 },
): ChangeMask {
  const { width, height, values } = mask
  // The hole covers whole blocks, so the picture ends at the block grid.
  const x0 = Math.max(0, Math.ceil(source.x0 / BLOCK - EPSILON) * BLOCK)
  const y0 = Math.max(0, Math.ceil(source.y0 / BLOCK - EPSILON) * BLOCK)
  const x1 = Math.min(Math.round(width * scale.x), Math.floor(source.x1 / BLOCK + EPSILON) * BLOCK)
  const y1 = Math.min(Math.round(height * scale.y), Math.floor(source.y1 / BLOCK + EPSILON) * BLOCK)
  const shorter = Math.min(x1 - x0, y1 - y0)
  const stripPx = Math.min(STRIP_PX, Math.round((shorter * STRIP_SHARE) / BLOCK) * BLOCK)
  if (stripPx <= 0) return mask

  const n = width * height
  const inside = new Uint8Array(n)
  const picture = new Uint8Array(n)
  for (let y = 0; y < height; y++) {
    const ry = (y + 0.5) * scale.y
    for (let x = 0; x < width; x++) {
      const rx = (x + 0.5) * scale.x
      if (rx < x0 || rx >= x1 || ry < y0 || ry >= y1) continue
      const i = y * width + x
      inside[i] = 1
      if ((values[i] ?? 0) <= 0) picture[i] = 1
    }
  }
  const renderPerPixel = (scale.x + scale.y) / 2
  const toPicture = distanceTo(picture, 1, width, height)
  const reach = Math.max(STRIP_GAP_PX / renderPerPixel, 1)
  const origin = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (!inside[i] && (values[i] ?? 0) > 0 && (toPicture[i] ?? Infinity) <= reach) origin[i] = 1
  }
  const strip = stripBeside(origin, width, height, stripPx, renderPerPixel)
  for (let i = 0; i < n; i++) if (!inside[i] && !origin[i]) strip[i] = 0
  return { ...mask, strip }
}

/** Per pixel of a line of `length` build pixels, the first and last render block it overlaps. */
function blockSpans(length: number, scale: number): { lo: Int32Array; hi: Int32Array } {
  const lo = new Int32Array(length)
  const hi = new Int32Array(length)
  for (let i = 0; i < length; i++) {
    lo[i] = Math.floor((i * scale) / BLOCK + EPSILON)
    hi[i] = Math.max(lo[i] ?? 0, Math.ceil(((i + 1) * scale) / BLOCK - EPSILON) - 1)
  }
  return { lo, hi }
}

/**
 * `extract` composited over its row-mean fill: a fresh, fully opaque
 * surface of the same size. `source` is the source sprite's rect in the
 * extract's pixels. Opaque pixels of the extract are kept exactly; every
 * other pixel shows the blurred fill in proportion to its transparency.
 */
export function rowMeanFill(extract: RasterSurface, source: PixelRect): RasterSurface {
  const { width, height } = extract
  const image = extract.ctx.getImageData(0, 0, width, height)
  const data = image.data
  const n = width * height
  const alpha = new Float32Array(n)
  const colour = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    alpha[i] = (data[i * 4 + 3] ?? 0) / 255
    for (let c = 0; c < 3; c++) colour[i * 3 + c] = (data[i * 4 + c] ?? 0) / 255
  }
  const rect = clampRect(source, width, height)
  const fill = baseFill(colour, alpha, width, height, rect)
  for (const box of FILL_BOXES) boxBlur(fill, width, height, (box - 1) / 2)

  const out = createRasterSurface(width, height)
  const result = out.ctx.createImageData(width, height)
  const px = result.data
  for (let i = 0; i < n; i++) {
    const a = alpha[i] ?? 0
    for (let c = 0; c < 3; c++) {
      const e = colour[i * 3 + c] ?? 0
      const f = fill[i * 3 + c] ?? 0
      px[i * 4 + c] = Math.round((e * a + f * (1 - a)) * 255)
    }
    px[i * 4 + 3] = 255
  }
  out.ctx.putImageData(result, 0, 0)
  out.markDirty()
  return out
}

function clampRect(rect: PixelRect, width: number, height: number): PixelRect {
  const x0 = Math.min(width, Math.max(0, Math.round(rect.x0)))
  const y0 = Math.min(height, Math.max(0, Math.round(rect.y0)))
  return {
    x0,
    y0,
    x1: Math.min(width, Math.max(x0, Math.round(rect.x1))),
    y1: Math.min(height, Math.max(y0, Math.round(rect.y1))),
  }
}

/**
 * The unblurred fill (RGB, [0, 1]): inside `rect` the nearest-known fill,
 * the side strips from the row means, above and below the band from the
 * column means of the band.
 */
function baseFill(
  colour: Float32Array,
  alpha: Float32Array,
  width: number,
  height: number,
  rect: PixelRect,
): Float32Array {
  const fill = new Float32Array(width * height * 3)
  const rw = rect.x1 - rect.x0
  const rh = rect.y1 - rect.y0
  const inner = rw > 0 && rh > 0 ? nearestKnownFill(colour, alpha, width, rect) : null
  if (!inner) {
    fill.fill(NEUTRAL)
    return fill
  }

  // The band: the source's rows across the whole width.
  const left = new EdgeMeans(rh)
  const right = new EdgeMeans(rh)
  for (let r = 0; r < rh; r++) {
    const row = (rect.y0 + r) * width
    for (let x = rect.x0; x < rect.x1 && !left.full(r); x++) {
      left.add(r, colour, row + x, alpha[row + x] ?? 0)
    }
    for (let x = rect.x1 - 1; x >= rect.x0 && !right.full(r); x--) {
      right.add(r, colour, row + x, alpha[row + x] ?? 0)
    }
  }
  const leftMeans = left.means()
  const rightMeans = right.means()
  const bandWeight = new Float32Array(rh * width)
  const bandColour = new Float32Array(rh * width * 3)
  for (let r = 0; r < rh; r++) {
    const y = rect.y0 + r
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const b = r * width + x
      const inside = x >= rect.x0 && x < rect.x1
      for (let c = 0; c < 3; c++) {
        const value = inside
          ? (inner[(r * rw + x - rect.x0) * 3 + c] ?? NEUTRAL)
          : ((x < rect.x0 ? leftMeans : rightMeans)[r * 3 + c] ?? NEUTRAL)
        fill[i * 3 + c] = value
        // Known pixels weigh in with their own colour, the strips fully.
        bandColour[b * 3 + c] = inside ? (colour[i * 3 + c] ?? 0) : value
      }
      bandWeight[b] = inside ? (alpha[i] ?? 0) : 1
    }
  }

  // Above and below the band, each column the same way.
  if (rect.y0 > 0 || rect.y1 < height) {
    const top = new EdgeMeans(width)
    const bottom = new EdgeMeans(width)
    for (let x = 0; x < width; x++) {
      for (let r = 0; r < rh && !top.full(x); r++) {
        top.add(x, bandColour, r * width + x, bandWeight[r * width + x] ?? 0)
      }
      for (let r = rh - 1; r >= 0 && !bottom.full(x); r--) {
        bottom.add(x, bandColour, r * width + x, bandWeight[r * width + x] ?? 0)
      }
    }
    const topMeans = top.means()
    const bottomMeans = bottom.means()
    for (let y = 0; y < height; y++) {
      if (y >= rect.y0 && y < rect.y1) continue
      const means = y < rect.y0 ? topMeans : bottomMeans
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < 3; c++) fill[(y * width + x) * 3 + c] = means[x * 3 + c] ?? NEUTRAL
      }
    }
  }
  return fill
}

/**
 * Alpha-weighted means of up to 32 known pixels per line (a row or a
 * column). A line without any known pixel takes the mean of the nearest
 * line that has one.
 */
class EdgeMeans {
  private readonly sums: Float64Array
  private readonly weights: Float64Array
  private readonly counts: Int32Array

  constructor(private readonly lines: number) {
    this.sums = new Float64Array(lines * 3)
    this.weights = new Float64Array(lines)
    this.counts = new Int32Array(lines)
  }

  full(line: number): boolean {
    return (this.counts[line] ?? 0) >= EDGE_PIXELS
  }

  add(line: number, colour: Float32Array, pixel: number, weight: number): void {
    if (weight <= 0) return
    for (let c = 0; c < 3; c++) {
      this.sums[line * 3 + c] =
        (this.sums[line * 3 + c] ?? 0) + (colour[pixel * 3 + c] ?? 0) * weight
    }
    this.weights[line] = (this.weights[line] ?? 0) + weight
    this.counts[line] = (this.counts[line] ?? 0) + 1
  }

  means(): Float32Array {
    const out = new Float32Array(this.lines * 3)
    const known = new Uint8Array(this.lines)
    for (let l = 0; l < this.lines; l++) known[l] = (this.weights[l] ?? 0) > 0 ? 1 : 0
    const nearest = distanceTo(known, 1, this.lines, 1)
    // The nearest known line: search outward by the distance found.
    for (let l = 0; l < this.lines; l++) {
      const d = nearest[l] ?? Infinity
      if (!Number.isFinite(d)) {
        for (let c = 0; c < 3; c++) out[l * 3 + c] = NEUTRAL
        continue
      }
      const step = Math.round(d)
      const from = known[l - step] ? l - step : l + step
      const w = this.weights[from] ?? 1
      for (let c = 0; c < 3; c++) out[l * 3 + c] = (this.sums[from * 3 + c] ?? 0) / w
    }
    return out
  }
}

/**
 * Inside `rect`, every pixel's colour mixed with an alpha-weighted fill
 * from its nearest known pixels (pull-push over an image pyramid):
 * `colour · a + nearby · (1 − a)`. Row-major RGB over the rect; null when
 * the rect holds no known pixel.
 */
function nearestKnownFill(
  colour: Float32Array,
  alpha: Float32Array,
  width: number,
  rect: PixelRect,
): Float32Array | null {
  const rw = rect.x1 - rect.x0
  const rh = rect.y1 - rect.y0
  // Level 0: premultiplied colour and weight over the rect.
  const levels: { w: number; h: number; p: Float32Array; a: Float32Array }[] = []
  {
    const p = new Float32Array(rw * rh * 3)
    const a = new Float32Array(rw * rh)
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const i = (rect.y0 + y) * width + rect.x0 + x
        const j = y * rw + x
        const weight = alpha[i] ?? 0
        a[j] = weight
        for (let c = 0; c < 3; c++) p[j * 3 + c] = (colour[i * 3 + c] ?? 0) * weight
      }
    }
    levels.push({ w: rw, h: rh, p, a })
  }
  // Pull: halve until one pixel, each coarse pixel the weighted mean of its children.
  for (;;) {
    const fine = levels[levels.length - 1]
    if (!fine || (fine.w === 1 && fine.h === 1)) break
    const w = Math.ceil(fine.w / 2)
    const h = Math.ceil(fine.h / 2)
    const p = new Float32Array(w * h * 3)
    const a = new Float32Array(w * h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0
        const s = [0, 0, 0]
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const fx = 2 * x + dx
            const fy = 2 * y + dy
            if (fx >= fine.w || fy >= fine.h) continue
            const k = fy * fine.w + fx
            sum += fine.a[k] ?? 0
            for (let c = 0; c < 3; c++) s[c] = (s[c] ?? 0) + (fine.p[k * 3 + c] ?? 0)
          }
        }
        const j = y * w + x
        const weight = Math.min(1, sum)
        a[j] = weight
        for (let c = 0; c < 3; c++) p[j * 3 + c] = sum > 0 ? ((s[c] ?? 0) / sum) * weight : 0
      }
    }
    levels.push({ w, h, p, a })
  }
  const topLevel = levels[levels.length - 1]
  if (!topLevel || (topLevel.a[0] ?? 0) <= 0) return null
  // Push: each level's colour plus the coarser level's filled colour where it is not opaque.
  let coarse = {
    w: topLevel.w,
    h: topLevel.h,
    c: topLevel.p.map((v, k) => v / (topLevel.a[Math.floor(k / 3)] ?? 1)),
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const level = levels[l]
    if (!level) break
    const c = new Float32Array(level.w * level.h * 3)
    for (let y = 0; y < level.h; y++) {
      const cy = Math.min(coarse.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5))
      const y0 = Math.floor(cy)
      const y1 = Math.min(coarse.h - 1, y0 + 1)
      const ty = cy - y0
      for (let x = 0; x < level.w; x++) {
        const cx = Math.min(coarse.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5))
        const x0 = Math.floor(cx)
        const x1 = Math.min(coarse.w - 1, x0 + 1)
        const tx = cx - x0
        const j = y * level.w + x
        const rest = 1 - (level.a[j] ?? 0)
        const k00 = (y0 * coarse.w + x0) * 3
        const k10 = (y0 * coarse.w + x1) * 3
        const k01 = (y1 * coarse.w + x0) * 3
        const k11 = (y1 * coarse.w + x1) * 3
        for (let ch = 0; ch < 3; ch++) {
          const cc = coarse.c
          const below =
            ((cc[k00 + ch] ?? 0) * (1 - tx) + (cc[k10 + ch] ?? 0) * tx) * (1 - ty) +
            ((cc[k01 + ch] ?? 0) * (1 - tx) + (cc[k11 + ch] ?? 0) * tx) * ty
          c[j * 3 + ch] = (level.p[j * 3 + ch] ?? 0) + rest * below
        }
      }
    }
    coarse = { w: level.w, h: level.h, c }
  }
  return coarse.c
}

/** Box widths (odd) whose `n` passes approximate a Gaussian of `sigma`. */
function gaussBoxes(sigma: number, n: number): number[] {
  const ideal = Math.sqrt((12 * sigma * sigma) / n + 1)
  let lower = Math.floor(ideal)
  if (lower % 2 === 0) lower--
  const upper = lower + 2
  const m = Math.round(
    (12 * sigma * sigma - n * lower * lower - 4 * n * lower - 3 * n) / (-4 * lower - 4),
  )
  return Array.from({ length: n }, (_, i) => (i < m ? lower : upper))
}

/** One box blur of `radius` over RGB `values` in place, both axes, edges clamped. */
function boxBlur(values: Float32Array, width: number, height: number, radius: number): void {
  const size = Math.max(width, height)
  const line = new Float32Array(size * 3)
  const pass = (count: number, length: number, index: (line: number, at: number) => number) => {
    const span = 2 * radius + 1
    for (let l = 0; l < count; l++) {
      for (let i = 0; i < length; i++) {
        const k = index(l, i) * 3
        for (let c = 0; c < 3; c++) line[i * 3 + c] = values[k + c] ?? 0
      }
      for (let c = 0; c < 3; c++) {
        const read = (i: number) => line[Math.min(length - 1, Math.max(0, i)) * 3 + c] ?? 0
        let sum = 0
        for (let i = -radius; i <= radius; i++) sum += read(i)
        for (let i = 0; i < length; i++) {
          values[index(l, i) * 3 + c] = sum / span
          sum += read(i + radius + 1) - read(i - radius)
        }
      }
    }
  }
  pass(height, width, (y, x) => y * width + x)
  pass(width, height, (x, y) => y * width + x)
}

/** The source sprite's rect in the render's pixels, not rounded. */
function sourceEdgesInRender(
  plan: ExpandPlan,
  spriteWidth: number,
  spriteHeight: number,
): PixelRect {
  const m = plan.renderMargins
  const kx = plan.render.width / (spriteWidth + m.left + m.right)
  const ky = plan.render.height / (spriteHeight + m.top + m.bottom)
  return {
    x0: m.left * kx,
    y0: m.top * ky,
    x1: (m.left + spriteWidth) * kx,
    y1: (m.top + spriteHeight) * ky,
  }
}

/** `rect` rounded outward to whole pixels. */
function roundedOutward(rect: PixelRect): PixelRect {
  return {
    x0: Math.floor(rect.x0 + EPSILON),
    y0: Math.floor(rect.y0 + EPSILON),
    x1: Math.ceil(rect.x1 - EPSILON),
    y1: Math.ceil(rect.y1 - EPSILON),
  }
}

/** What an Expand submission sends, at render size. */
interface ExpandExtract {
  /** The flattened scene over the render rect, with its transparency. */
  flattened: RasterSurface
  /** The flattened scene composited over the row-mean fill: fully opaque, the image sent. */
  filled: RasterSurface
  /** The change mask over the render rect. */
  mask: ChangeMask
}

function sourceOf(doc: Document, sourceSpriteId: SpriteId) {
  const source = doc.sprites.find((o) => o.id === sourceSpriteId)
  if (!source) throw new Error('expandMask: source sprite not found in this document')
  return source
}

/**
 * The extract, its fill and its change mask at the plan's render size: the
 * flattened scene over the plan's render rect in `sourceSpriteId`'s frame.
 * Refused with `no-hole` when the frame is already covered by the picture.
 */
export function expandExtract(
  doc: Document,
  sourceSpriteId: SpriteId,
  plan: ExpandPlan,
): { ok: true; extract: ExpandExtract } | { ok: false; reason: ExpandHoleRefusal } {
  const source = sourceOf(doc, sourceSpriteId)
  const flattened = extractFlattenedClipSized(doc, sourceSpriteId, plan.renderMargins, plan.render)
  const { width, height } = flattened
  const built = buildExpandMask(flattened.ctx.getImageData(0, 0, width, height).data, width, height)
  if (!built.ok) return built
  const rect = sourceEdgesInRender(plan, source.content.width, source.content.height)
  return {
    ok: true,
    extract: {
      flattened,
      filled: rowMeanFill(flattened, roundedOutward(rect)),
      mask: withExpandStrip(built.mask, rect),
    },
  }
}

/**
 * The same hole on a build reduced to at most 256 px on its longest side,
 * over the same render rect: fast enough for a live tint and for
 * availability. `scale` is render pixels per mask pixel, per axis.
 */
export function reducedExpandMask(
  doc: Document,
  sourceSpriteId: SpriteId,
  plan: ExpandPlan,
): { ok: true; mask: ChangeMask; scale: BuildScale } | { ok: false; reason: ExpandHoleRefusal } {
  const source = sourceOf(doc, sourceSpriteId)
  const { width: rw, height: rh } = plan.render
  const k = Math.min(1, REDUCED_MAX_SIDE / Math.max(rw, rh))
  const size = { width: Math.max(1, Math.round(rw * k)), height: Math.max(1, Math.round(rh * k)) }
  const flattened = extractFlattenedClipSized(doc, sourceSpriteId, plan.renderMargins, size)
  const scale = { x: rw / size.width, y: rh / size.height }
  const data = flattened.ctx.getImageData(0, 0, size.width, size.height).data
  const built = buildExpandMask(data, size.width, size.height, scale)
  if (!built.ok) return built
  const rect = sourceEdgesInRender(plan, source.content.width, source.content.height)
  return { ok: true, mask: withExpandStrip(built.mask, rect, scale), scale }
}
