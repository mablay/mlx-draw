// canvas/mask.ts
//
// Mask operations: luminance→alpha conversion for the backend's grayscale
// mask PNG, entity-mask mapping into a sprite's own space (the Magic Mask
// stencil), and the exact full-resolution stencil footprint.
// Mapping goes through the shared Konva-backed world transforms
// (canvas/geometry.ts). Pure module: no store access — callers own session
// state and command wiring.
// (@doc docs/frontend/canvas-operations.md#compositing-and-mask-operations)

import Konva from 'konva'
import type { CropBox } from '@/backend/segment'
import { createRasterSurface } from '@/canvas/raster'
import { spriteWorldTransform } from '@/canvas/geometry'
import type { CanvasSprite, RasterSurface } from '@/types/canvas'

/**
 * Grayscale luminance → real alpha, in place on `surface`: the backend's
 * mask PNG decodes with alpha 255 everywhere and the matte value in the
 * red channel, while the app's masks are real-alpha canvases. `crop` selects
 * the source region (the surface is sized to the crop). rgb is forced white
 * wherever alpha is nonzero. Shared by the live Magic Mask preview tint and
 * the entity stencil.
 */
export function maskFromLuminance(
  surface: RasterSurface,
  source: CanvasImageSource,
  crop: CropBox,
): void {
  surface.ctx.drawImage(
    source,
    crop.x,
    crop.y,
    crop.width,
    crop.height,
    0,
    0,
    crop.width,
    crop.height,
  )
  const data = surface.ctx.getImageData(0, 0, crop.width, crop.height)
  const pixels = data.data
  for (let i = 0; i < pixels.length; i += 4) {
    // L-mode PNG decodes with R=G=B=luminance; the red channel is the matte value.
    const luminance = pixels[i] ?? 0
    pixels[i] = 255
    pixels[i + 1] = 255
    pixels[i + 2] = 255
    pixels[i + 3] = luminance
  }
  surface.ctx.putImageData(data, 0, 0)
  surface.markDirty()
}

/**
 * Map an entity-mask matte (real alpha, already luminance-converted) into
 * `sprite`'s own pixel space and intersect it with the sprite's composite:
 * the result is the sprite's stencil — "mapped mask ∩ painted alpha",
 * sprite-sized, soft (the matte's alpha ramp survives the resample). The
 * mapping composes the sprite's inverse world matrix (fresh Konva-backed
 * transform from canvas/geometry.ts — rotation-aware, the same projection
 * the live stage uses) with `maskToWorld` (mask pixels → world), drawn
 * with high-quality resampling. `clip` replaces the sprite's composite as
 * the painted alpha the mask is intersected with (the Magic Mask cut-out
 * passes the flattened picture rendered in the sprite's space); it must be
 * composite-sized. Pure: no store access.
 */
export function mapMaskIntoSpriteSpace(
  sprite: CanvasSprite,
  matte: RasterSurface,
  maskToWorld: Konva.Transform,
  clip: RasterSurface = sprite.composite,
): RasterSurface {
  // Sprite-local ← world ← mask-pixel: multiply composes right-to-left.
  // The inverse transform is fresh per call and only ever read afterwards.
  const combined = spriteWorldTransform(sprite).invert().multiply(maskToWorld)
  const [a, b, c, d, e, f] = combined.getMatrix()

  const stencil = createRasterSurface(sprite.composite.width, sprite.composite.height)
  stencil.ctx.imageSmoothingQuality = 'high'
  stencil.ctx.setTransform(a ?? 1, b ?? 0, c ?? 0, d ?? 1, e ?? 0, f ?? 0)
  stencil.ctx.drawImage(matte.canvas, 0, 0)
  stencil.ctx.setTransform(1, 0, 0, 1, 0, 0)
  stencil.ctx.globalCompositeOperation = 'destination-in'
  stencil.ctx.drawImage(clip.canvas, 0, 0)
  stencil.ctx.globalCompositeOperation = 'source-over'
  stencil.markDirty()
  return stencil
}

/** Alpha at or above this counts as painted on a footprint scan (same threshold the composite-footprint pass uses). */
const FOOTPRINT_ALPHA_MIN = 10

/**
 * Bounding box, in the stencil's own pixel coordinates, of its painted
 * pixels — the EXACT full-resolution scan (no downsampling: the stencil is
 * already sprite-sized). Distinct from the sampled composite-footprint pass
 * in canvas/bounds.ts. Null when the stencil is fully transparent.
 */
export function stencilFootprintRect(
  stencil: RasterSurface,
): { x: number; y: number; width: number; height: number } | null {
  const data = stencil.ctx.getImageData(0, 0, stencil.width, stencil.height).data
  let minX = stencil.width
  let minY = stencil.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < stencil.height; y++) {
    const row = y * stencil.width * 4
    for (let x = 0; x < stencil.width; x++) {
      if ((data[row + x * 4 + 3] ?? 0) >= FOOTPRINT_ALPHA_MIN) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0) return null
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}
