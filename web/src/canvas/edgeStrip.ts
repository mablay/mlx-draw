// canvas/edgeStrip.ts
//
// The strip of kept picture beside an area drawn anew: it joins the redraw
// late and fades into the original at its far end, so the area's edge
// leaves no seam (@doc docs/backend/replace.md#the-strip). Its value says
// how close a pixel is to the area: 1 in the area the strip starts from,
// falling evenly to 0 at the strip's far end, whether a pixel is kept
// picture or drawn anew. The backend reads both the start step and the paste
// weight from that value; the high value inside the area keeps the change
// mask's own fade from showing between area and strip.
//
// Replace runs the strip all around its area. Expand runs it only along the
// source rect's straight edges, never around a cut-out's outline, which
// would redraw the cut-out itself
// (@doc docs/frontend/expand.md#context-hole-and-fill).

import { distanceTo } from '@/canvas/changeMask'

/** The strip's full width, in render pixels. */
export const STRIP_PX = 64

/**
 * The strip beside `origin` (1 = where the strip starts from), `stripPx`
 * render pixels wide: closeness by distance alone, so 1 in `origin` itself.
 * `renderPerPixel` is render pixels per pixel of this build.
 */
export function stripBeside(
  origin: Uint8Array,
  width: number,
  height: number,
  stripPx: number,
  renderPerPixel: number,
): Float32Array {
  const strip = new Float32Array(width * height)
  if (stripPx <= 0) return strip
  const distance = distanceTo(origin, 1, width, height)
  for (let i = 0; i < strip.length; i++) {
    const d = (distance[i] ?? Infinity) * renderPerPixel
    strip[i] = Math.min(1, Math.max(0, (stripPx + 0.5 - d) / stripPx))
  }
  return strip
}
