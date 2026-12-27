// canvas/crop.ts
//
// Cropping a sprite's pixels (@doc docs/frontend/crop.md#the-result): the
// kept rect of the content and mask rasters, the raster it is stored in,
// and the transform and blur that make it look the same on the canvas.
//
// Pure: no store access.

import { croppedSpriteDims, type Dimensions } from '@/backend/sizes'
import { extendedSize } from '@/canvas/changeMask'
import { clampEffect } from '@/canvas/effects'
import { clampCrop } from '@/canvas/expandPlan'
import { createRasterSurface } from '@/canvas/raster'
import { sourceFittingTransform } from '@/canvas/sprite'
import type { CanvasSprite, RasterSurface, SpriteMargins, Transform } from '@/types/canvas'

/** What a crop of a sprite comes out as, before any pixel is touched. */
export interface CropPlan {
  /** Whole sprite pixels cut away per side. */
  cut: SpriteMargins
  /** The kept rect's size in the sprite's own pixels. */
  kept: Dimensions
  /** The raster the kept rect is stored in: `kept`, or a finer one. */
  raster: Dimensions
  transform: Transform
  /** The blur effect in the new raster's pixels. */
  blur: number
}

/** `cut` as the signed extension the shared frame geometry works with. */
export function cutToExtension(cut: SpriteMargins): SpriteMargins {
  // `0 -` rather than a unary minus: no negative zero.
  return { left: 0 - cut.left, top: 0 - cut.top, right: 0 - cut.right, bottom: 0 - cut.bottom }
}

/** Whether `cut` is whole pixels, only inward, and leaves enough of the picture. */
export function isCutPossible(sprite: CanvasSprite, cut: SpriteMargins): boolean {
  if (Object.values(cut).some((side) => !Number.isInteger(side) || side < 0)) return false
  const e = cutToExtension(cut)
  const { width, height } = sprite.content
  return (
    clampCrop(e.left, e.right, width) === e.left && clampCrop(e.top, e.bottom, height) === e.top
  )
}

/** The crop of `sprite` by `cut`, or null when it cuts nothing or is not possible. */
export function planCrop(sprite: CanvasSprite, cut: SpriteMargins): CropPlan | null {
  if (cut.left + cut.top + cut.right + cut.bottom === 0 || !isCutPossible(sprite, cut)) return null
  const extension = cutToExtension(cut)
  const kept = extendedSize(sprite, extension)
  const { scaleX, scaleY } = sprite.transform
  const raster = croppedSpriteDims(kept, {
    width: kept.width * Math.abs(scaleX),
    height: kept.height * Math.abs(scaleY),
  })
  // The renderer turns the blur into output pixels by the geometric mean of
  // both axis scales; the same mean carries it over to the new raster.
  const density = Math.sqrt((raster.width / kept.width) * (raster.height / kept.height))
  return {
    cut: { ...cut },
    kept,
    raster,
    transform: sourceFittingTransform(sprite, raster.width, raster.height, extension),
    blur: clampEffect('blur', sprite.effects.blur * density),
  }
}

/** The planned crop of one of the sprite's rasters (content or mask), as a new surface. */
export function cropRaster(source: RasterSurface, plan: CropPlan): RasterSurface {
  const { cut, kept, raster } = plan
  const exact = createRasterSurface(kept.width, kept.height)
  exact.ctx.drawImage(source.canvas, -cut.left, -cut.top)
  if (raster.width === kept.width && raster.height === kept.height) return exact
  // Resampled from the cut copy, so no pixel from outside bleeds into the edge.
  const finer = createRasterSurface(raster.width, raster.height)
  finer.ctx.imageSmoothingQuality = 'high'
  finer.ctx.drawImage(exact.canvas, 0, 0, raster.width, raster.height)
  return finer
}
