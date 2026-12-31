// tools/brush-coverage.ts
//
// Pure brush coverage math — no Konva, no pointer events. A brush covers a
// pixel by its distance to the pointer path: every pixel remembers the
// nearest the path ever came, and the brush profile turns that distance into
// alpha. A stroke therefore has the cross-section of a single dab at every
// hardness, however slowly, densely or often the pointer passes; a dab is
// simply a path of one point
// (@doc docs/frontend/brush-live-preview.md#the-shape-of-a-stroke).
//
// All coordinates are in the target's local raster space, where a pixel's
// centre lies half a pixel past its index.

import { createRasterSurface } from '@/canvas/raster'
import type { RasterSurface, Vector2 } from '@/types/canvas'

// ---------------------------------------------------------------------------
// Pixel rectangles
// ---------------------------------------------------------------------------

/** An integer pixel rectangle in a target's local raster space. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** The smallest rectangle covering both; null stands for "nothing". */
export function unionRects(a: PixelRect | null, b: PixelRect | null): PixelRect | null {
  if (!a) return b
  if (!b) return a
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

/** `rect` clipped to a `width`×`height` raster; null when nothing is left. */
export function clipRect(rect: PixelRect | null, width: number, height: number): PixelRect | null {
  if (!rect) return null
  const x = Math.max(0, rect.x)
  const y = Math.max(0, rect.y)
  const right = Math.min(width, rect.x + rect.width)
  const bottom = Math.min(height, rect.y + rect.height)
  if (right <= x || bottom <= y) return null
  return { x, y, width: right - x, height: bottom - y }
}

// ---------------------------------------------------------------------------
// Brush color
// ---------------------------------------------------------------------------

/** Channels 0–255. */
interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** The pixel any CSS color paints. */
function pixelOfColor(color: string): Rgba {
  const { ctx } = createRasterSurface(1, 1)
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data
  return { r, g, b, a }
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

/** A brush's falloff: full strength up to `core`, linear down to nothing at `rim` (local pixels). */
interface BrushProfile {
  core: number
  rim: number
}

/**
 * Full strength out to the `hardness` fraction of the radius, then a linear
 * falloff to the edge. The falloff is never narrower than one pixel, centred
 * on the radius for a fully hard brush, so hard edges stay anti-aliased.
 */
function brushProfile(radius: number, hardness: number): BrushProfile {
  const soft = (1 - Math.min(1, Math.max(0, hardness))) * radius
  const width = Math.max(1, soft)
  const rim = radius + (width - soft) / 2
  return { core: rim - width, rim }
}

/** The integer pixels within `rim` of the segment from `a` to `b`. */
function segmentBounds(a: Vector2, b: Vector2, rim: number): PixelRect {
  const x = Math.floor(Math.min(a.x, b.x) - rim)
  const y = Math.floor(Math.min(a.y, b.y) - rim)
  const right = Math.ceil(Math.max(a.x, b.x) + rim)
  const bottom = Math.ceil(Math.max(a.y, b.y) + rim)
  return { x, y, width: right - x, height: bottom - y }
}

// ---------------------------------------------------------------------------
// Coverage of a growing path
// ---------------------------------------------------------------------------

export interface BrushCoverage {
  /** Start the path with a dab at `point`; returns the changed pixels (null: none on the raster). */
  start(point: Vector2): PixelRect | null
  /** Continue the path in a straight line to `point`; returns the changed pixels. */
  lineTo(point: Vector2): PixelRect | null
  /**
   * Write the pixels of `rect` into `surface`, replacing what it holds
   * there. `at` is where the rectangle's top-left lands (integer pixels;
   * the same place by default).
   */
  write(surface: RasterSurface, rect: PixelRect, at?: Vector2): void
}

/** The coverage of one path on a `width`×`height` raster, drawn in `color`. */
export function createBrushCoverage(
  width: number,
  height: number,
  radius: number,
  hardness: number,
  color: string,
): BrushCoverage {
  const { core, rim } = brushProfile(radius, hardness)
  const rimSq = rim * rim
  const { r, g, b: blue, a: full } = pixelOfColor(color)
  const slope = full / (rim - core)
  // Squared distance of every pixel centre to the path so far.
  const nearest = new Float32Array(width * height).fill(Number.POSITIVE_INFINITY)
  let last: Vector2 = { x: 0, y: 0 }

  /** Bring every pixel within reach of the segment up to date. */
  function cover(a: Vector2, b: Vector2, isStart: boolean): PixelRect | null {
    const rect = clipRect(segmentBounds(a, b, rim), width, height)
    if (!rect) return null
    const abx = b.x - a.x
    const aby = b.y - a.y
    const lengthSq = abx * abx + aby * aby
    const minX = Math.min(a.x, b.x)
    const maxX = Math.max(a.x, b.x)
    const minY = Math.min(a.y, b.y)
    const maxY = Math.max(a.y, b.y)
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      const py = y + 0.5
      // Only the part of the row the brush can reach from this segment.
      const beyond = Math.max(0, minY - py, py - maxY)
      const halfSq = rimSq - beyond * beyond
      if (halfSq <= 0) continue
      const half = Math.sqrt(halfSq)
      const from = Math.max(rect.x, Math.floor(minX - half))
      const to = Math.min(rect.x + rect.width, Math.ceil(maxX + half))
      const dy = py - a.y
      for (let x = from; x < to; x++) {
        const dx = x + 0.5 - a.x
        const along = dx * abx + dy * aby
        // Behind the segment its start is nearest, which the path so far
        // already accounts for.
        if (along <= 0 && !isStart) continue
        const t = along <= 0 ? 0 : along >= lengthSq ? 1 : along / lengthSq
        const ox = dx - t * abx
        const oy = dy - t * aby
        const distanceSq = ox * ox + oy * oy
        const i = y * width + x
        if (distanceSq < nearest[i]!) nearest[i] = distanceSq
      }
    }
    return rect
  }

  return {
    start(point: Vector2): PixelRect | null {
      last = point
      return cover(point, point, true)
    },
    lineTo(point: Vector2): PixelRect | null {
      const from = last
      last = point
      if (from.x === point.x && from.y === point.y) return null
      return cover(from, point, false)
    },
    write(surface: RasterSurface, rect: PixelRect, at: Vector2 = rect): void {
      const image = surface.ctx.createImageData(rect.width, rect.height)
      const { data } = image
      let o = 0
      for (let y = rect.y; y < rect.y + rect.height; y++) {
        let i = y * width + rect.x
        for (let x = 0; x < rect.width; x++, i++, o += 4) {
          const distanceSq = nearest[i]!
          if (distanceSq >= rimSq) continue
          data[o] = r
          data[o + 1] = g
          data[o + 2] = blue
          data[o + 3] = Math.min(full, (rim - Math.sqrt(distanceSq)) * slope)
        }
      }
      surface.ctx.putImageData(image, at.x, at.y)
      surface.markDirty()
    },
  }
}

// ---------------------------------------------------------------------------
// A single dab
// ---------------------------------------------------------------------------

/** What one click covers. */
export interface BrushDab {
  /** The raster pixels it can touch. */
  bounds: PixelRect
  /** Write the dab into `surface` with the top-left of `bounds` at `at` (integer pixels). */
  write(surface: RasterSurface, at: Vector2): void
}

/**
 * The dab at `point` on a `width`×`height` raster — the same pixels as a path
 * of only that point, computed for its own area alone. Null when it misses
 * the raster.
 */
export function brushDab(
  width: number,
  height: number,
  radius: number,
  hardness: number,
  color: string,
  point: Vector2,
): BrushDab | null {
  const { rim } = brushProfile(radius, hardness)
  const bounds = clipRect(segmentBounds(point, point, rim), width, height)
  if (!bounds) return null
  const coverage = createBrushCoverage(bounds.width, bounds.height, radius, hardness, color)
  coverage.start({ x: point.x - bounds.x, y: point.y - bounds.y })
  const whole = { x: 0, y: 0, width: bounds.width, height: bounds.height }
  return { bounds, write: (surface, at) => coverage.write(surface, whole, at) }
}
