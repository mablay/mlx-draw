// tools/brush-stamp.ts
//
// Pure stamp math for the brush tool — no Konva, no
// pointer events. Two halves:
//   placeStamps    — stamps every `spacing` of path travelled, along the
//                    segment between the previous and current stroke points
//   makeBrushStamp — the single stamp bitmap that gets drawImage'd at every
//                    placed point (soft radial falloff or hard disc)
// Stamping is distance-based, not time-based: spacing lives in the same space
// as the points passed in (local raster pixels when actually painting, screen
// pixels if a screen-space outline ever needs it), so fast strokes produce no
// gaps and slow strokes no beading, independent of frame rate. Fixtures live
// in src/selfchecks/brush-coords.spec.ts.

import type { Vector2 } from '@/types/canvas'

// ---------------------------------------------------------------------------
// Stamp placement along a segment
// ---------------------------------------------------------------------------

export interface StampPlacement {
  /** Stamp centres for this segment, in the same space as `prev`/`next`. */
  stamps: Vector2[]
  /**
   * Path distance travelled since the last stamp, at `next` (always below
   * `spacing`). Pass it back as `carried` with `next` as the following
   * segment's `prev`, so spacing follows the pointer's actual path across
   * the whole stroke — a stroke that doubles back or wiggles keeps
   * stamping, and the remainder is deferred, never dropped.
   */
  carried: number
}

/**
 * Stamps along `prev -> next`, one every `spacing` of path travelled. The
 * first lands once `carried` (the travel since the previous stamp) plus the
 * distance along this segment reaches `spacing`. Spacing is measured along
 * the path, not as straight-line distance from the last stamp: moving back
 * and forth within one spacing of a stamp still travels, and still stamps.
 * Stamps are placed strictly after `prev`; the caller places the initial
 * dab at the press point itself, so a click without a drag still produces
 * paint.
 */
export function placeStamps(
  prev: Vector2,
  next: Vector2,
  spacing: number,
  carried = 0,
): StampPlacement {
  // Defensive: a non-positive/NaN spacing would loop forever or place
  // nothing meaningful — emit no stamps and carry nothing.
  if (!(spacing > 0) || !Number.isFinite(spacing)) return { stamps: [], carried: 0 }
  const dx = next.x - prev.x
  const dy = next.y - prev.y
  const dist = Math.hypot(dx, dy)
  const stamps: Vector2[] = []
  let at = spacing - carried
  if (dist > 0) {
    const ux = dx / dist
    const uy = dy / dist
    for (; at <= dist; at += spacing) {
      stamps.push({ x: prev.x + ux * at, y: prev.y + uy * at })
    }
  }
  return { stamps, carried: spacing - (at - dist) }
}

// ---------------------------------------------------------------------------
// Stamp bitmap factory
// ---------------------------------------------------------------------------

const HEX_RGB = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i
const RGBA = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/

interface ParsedColor {
  r: number
  g: number
  b: number
  a: number
}

function hexByte(group: string | undefined): number {
  return parseInt(group ?? '00', 16)
}

function decInt(group: string | undefined): number {
  return parseInt(group ?? '0', 10)
}

/**
 * Parse any CSS color via the canvas fillStyle read-back (which per spec
 * serializes to `#rrggbb` when opaque, `rgba(r, g, b, a)` otherwise —
 * including alpha-hex input). An invalid color reads back as transparent
 * black, which just yields a blank stamp.
 */
function probeColor(ctx: CanvasRenderingContext2D, color: string): ParsedColor | null {
  ctx.fillStyle = color
  const normalized = ctx.fillStyle
  const hex = HEX_RGB.exec(normalized)
  if (hex) {
    return { r: hexByte(hex[1]), g: hexByte(hex[2]), b: hexByte(hex[3]), a: 1 }
  }
  const rgba = RGBA.exec(normalized)
  if (rgba) {
    return { r: decInt(rgba[1]), g: decInt(rgba[2]), b: decInt(rgba[3]), a: Number(rgba[4] ?? '1') }
  }
  return null
}

function rgba(parsed: ParsedColor, alpha: number): string {
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${alpha})`
}

/**
 * A single stamp bitmap: `radiusPx`-radius disc centered in a
 * ceil(2·radiusPx)² canvas. Soft radial gradient when `hardness < 1` (fully
 * opaque core out to the `hardness` fraction of the radius, linear falloff
 * to transparent at the edge); hard disc when `hardness === 1`. The color's
 * own alpha (if any) is the stamp's center alpha.
 */
export function makeBrushStamp(
  radiusPx: number,
  hardness: number,
  color: string,
): HTMLCanvasElement {
  const diameter = Math.max(1, Math.ceil(radiusPx * 2))
  const canvas = document.createElement('canvas')
  canvas.width = diameter
  canvas.height = diameter
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  const center = diameter / 2
  const parsed = probeColor(ctx, color)
  const solid = parsed ? rgba(parsed, parsed.a) : color
  const transparent = parsed ? rgba(parsed, 0) : 'rgba(0, 0, 0, 0)'
  const hardness01 = Math.min(1, Math.max(0, hardness))
  if (hardness01 === 1) {
    ctx.fillStyle = solid
    ctx.beginPath()
    ctx.arc(center, center, radiusPx, 0, Math.PI * 2)
    ctx.fill()
  } else {
    const gradient = ctx.createRadialGradient(center, center, 0, center, center, radiusPx)
    gradient.addColorStop(0, solid)
    gradient.addColorStop(hardness01, solid)
    gradient.addColorStop(1, transparent)
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, diameter, diameter)
  }
  return canvas
}

// The stamp bitmap is reused across a stroke (and between strokes with the
// same settings): one bitmap per radiusPx + hardness + color, drawImage'd
// repeatedly into scratch and the live preview.
const stampCache = new Map<string, HTMLCanvasElement>()
const STAMP_CACHE_MAX = 32

/** Cached entry point over `makeBrushStamp`, keyed by radiusPx + hardness + color. */
export function getBrushStamp(
  radiusPx: number,
  hardness: number,
  color: string,
): HTMLCanvasElement {
  const key = `${radiusPx}|${hardness}|${color}`
  const cached = stampCache.get(key)
  if (cached) return cached
  const stamp = makeBrushStamp(radiusPx, hardness, color)
  if (stampCache.size >= STAMP_CACHE_MAX) stampCache.clear()
  stampCache.set(key, stamp)
  return stamp
}

// ---------------------------------------------------------------------------
// Stamp footprints
// ---------------------------------------------------------------------------

/** An integer pixel rectangle in a target's local raster space. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * The integer pixels a stamp bitmap of `size`² covers when drawn with its
 * top-left at the fractional local point (`left`, `top`), plus a one-pixel
 * margin for the resampling of a sub-pixel placement. Every region that
 * tracks where stamps landed (a stroke's changed area, the live preview's
 * dirty area) goes through this, so they can never disagree.
 */
export function stampBounds(left: number, top: number, size: number): PixelRect {
  const x = Math.floor(left) - 1
  const y = Math.floor(top) - 1
  return {
    x,
    y,
    width: Math.ceil(left + size) + 1 - x,
    height: Math.ceil(top + size) + 1 - y,
  }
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
