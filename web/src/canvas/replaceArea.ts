// canvas/replaceArea.ts
//
// Raster operations on a sprite's Replace area
// (@doc docs/frontend/replace-area.md#the-area): real-alpha surfaces of the
// sprite's own raster size, white where selected. Every operation returns a
// new surface and leaves its inputs untouched, so undo snapshots and the
// per-surface scan (canvas/replaceMask `maskSelection`) stay valid. No store
// access.

import { distanceTo } from '@/canvas/changeMask'
import { stencilFootprintRect } from '@/canvas/mask'
import { cloneRasterSurface, createRasterSurface } from '@/canvas/raster'
import type { RasterSurface } from '@/types/canvas'

/** How far an object pick reaches past the object's outline, in % of its longer side. */
const OBJECT_GROW_PERCENT = 2
/** The least an object pick grows, in the sprite's own pixels. */
const OBJECT_GROW_MIN_PX = 3
/** Matte alpha (of 255) from which a pixel belongs to the picked object. */
const OBJECT_ALPHA_MIN = 128

/** `area` with `shape` (same size) added to it, or taken out of it. */
export function combineAreas(
  area: RasterSurface,
  shape: RasterSurface,
  mode: 'add' | 'subtract',
): RasterSurface {
  const out = cloneRasterSurface(area)
  out.ctx.globalCompositeOperation = mode === 'add' ? 'source-over' : 'destination-out'
  out.ctx.drawImage(shape.canvas, 0, 0)
  out.ctx.globalCompositeOperation = 'source-over'
  out.markDirty()
  return out
}

/** Everything `area` leaves out. */
export function invertArea(area: RasterSurface): RasterSurface {
  const out = createRasterSurface(area.width, area.height)
  out.ctx.fillStyle = '#fff'
  out.ctx.fillRect(0, 0, out.width, out.height)
  out.ctx.globalCompositeOperation = 'destination-out'
  out.ctx.drawImage(area.canvas, 0, 0)
  out.ctx.globalCompositeOperation = 'source-over'
  out.markDirty()
  return out
}

/**
 * The area an object pick selects: the segmenter's matte (real alpha, over
 * the whole sprite at any resolution) at `width`×`height`, as a hard shape
 * grown past its outline. A segmentation hugs its object, and any rim left
 * outside the area makes the old object grow back
 * (@doc docs/frontend/replace-area.md#picking-objects). Null when the matte
 * holds no object.
 */
export function objectArea(
  matte: RasterSurface,
  width: number,
  height: number,
): RasterSurface | null {
  const scaled = createRasterSurface(width, height)
  scaled.ctx.imageSmoothingQuality = 'high'
  scaled.ctx.drawImage(matte.canvas, 0, 0, width, height)
  const box = stencilFootprintRect(scaled)
  if (!box) return null
  const grow = Math.max(
    OBJECT_GROW_MIN_PX,
    (OBJECT_GROW_PERCENT / 100) * Math.max(box.width, box.height),
  )
  // Only the object's box widened by the growth can change.
  const pad = Math.ceil(grow) + 1
  const x0 = Math.max(0, box.x - pad)
  const y0 = Math.max(0, box.y - pad)
  const w = Math.min(width, box.x + box.width + pad) - x0
  const h = Math.min(height, box.y + box.height + pad) - y0
  const image = scaled.ctx.getImageData(x0, y0, w, h)
  const pixels = image.data
  const flags = new Uint8Array(w * h)
  let any = false
  for (let i = 0; i < flags.length; i++) {
    if ((pixels[i * 4 + 3] ?? 0) < OBJECT_ALPHA_MIN) continue
    flags[i] = 1
    any = true
  }
  if (!any) return null
  const distance = distanceTo(flags, 1, w, h)
  for (let i = 0; i < flags.length; i++) {
    pixels[i * 4] = 255
    pixels[i * 4 + 1] = 255
    pixels[i * 4 + 2] = 255
    pixels[i * 4 + 3] = (distance[i] ?? Infinity) <= grow ? 255 : 0
  }
  const out = createRasterSurface(width, height)
  out.ctx.putImageData(image, x0, y0)
  out.markDirty()
  return out
}
