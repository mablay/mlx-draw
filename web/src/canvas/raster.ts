// canvas/raster.ts
//
// Raster surface allocation, cloning, opaque-mask creation, pending-
// placeholder creation, and the one pure content-through-mask compositing
// primitive — the canvas2D surface operations every sprite layer is built
// on. No Konva, no document access: callers own what a surface is used for.
// (@doc docs/frontend/canvas-operations.md#the-sprite-triplet-and-its-invariants)

import type { RasterSurface } from '@/types/canvas'

export function createRasterSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return {
    width,
    height,
    canvas,
    ctx,
    markDirty() {
      // No-op for now — a hook for future dirty-rect tracking, so callers
      // don't need to change when that lands.
    },
  }
}

/**
 * Deep copy of a surface: new canvas at the same dimensions, pixels drawn
 * in. The one place pixels are cloned — undo snapshots (paint-stroke
 * before/after) and sprite duplication both go through this, so neither can
 * alias the live canvas.
 */
export function cloneRasterSurface(source: RasterSurface): RasterSurface {
  const clone = createRasterSurface(source.width, source.height)
  clone.ctx.drawImage(source.canvas, 0, 0)
  return clone
}

/**
 * Fully-opaque white mask — the "everything revealed" starting state for a
 * fresh sprite's alpha mask and for flatten-in-place's mask reset.
 */
export function createOpaqueMask(width: number, height: number): RasterSurface {
  const mask = createRasterSurface(width, height)
  mask.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
  mask.ctx.fillRect(0, 0, width, height)
  mask.markDirty()
  return mask
}

/**
 * The one compositing primitive: `content` drawn through `mask`'s alpha
 * into a `composite` surface. With a supplied `composite` it is rebuilt in
 * place (the write funnel's in-place update, where callers own stable
 * composite identity and Konva cache invalidation); without one, a fresh
 * surface at the content's dimensions is created (project deserialization,
 * sprite construction — fresh sprites have no stage dependencies yet).
 *
 * Clear → state reset → content source-over → mask destination-in → state
 * reset → markDirty, so no composite state ever leaks into the next draw.
 * The write funnel's exact byte sequence — every consumer of content×mask
 * compositing goes through this.
 */
export function compositeThroughMask(
  content: RasterSurface,
  mask: RasterSurface,
  composite: RasterSurface = createRasterSurface(content.width, content.height),
): RasterSurface {
  composite.ctx.clearRect(0, 0, composite.width, composite.height)
  composite.ctx.globalAlpha = 1
  composite.ctx.globalCompositeOperation = 'source-over'
  composite.ctx.drawImage(content.canvas, 0, 0)
  composite.ctx.globalCompositeOperation = 'destination-in'
  composite.ctx.drawImage(mask.canvas, 0, 0)
  composite.ctx.globalCompositeOperation = 'source-over'
  composite.ctx.globalAlpha = 1
  composite.markDirty()
  return composite
}

/**
 * Cheap blur: downscale then upscale with smoothing, instead of a real
 * box/gaussian pass. Larger `radius` means a smaller intermediate size and
 * therefore *more* blur, at no extra cost — the opposite of a real blur
 * kernel, where a bigger radius costs more. Good enough for a pending
 * sprite's placeholder frame, where the result doesn't need to be
 * high-fidelity, is fast even at a high radius, and gets thrown away
 * within a couple of seconds anyway.
 */
function fastBlur(source: RasterSurface, radius: number): RasterSurface {
  const factor = Math.max(1, radius)
  const smallWidth = Math.max(1, Math.round(source.width / factor))
  const smallHeight = Math.max(1, Math.round(source.height / factor))

  const small = createRasterSurface(smallWidth, smallHeight)
  small.ctx.imageSmoothingEnabled = true
  small.ctx.drawImage(source.canvas, 0, 0, smallWidth, smallHeight)

  const result = createRasterSurface(source.width, source.height)
  result.ctx.imageSmoothingEnabled = true
  result.ctx.drawImage(small.canvas, 0, 0, source.width, source.height)
  result.markDirty()
  return result
}

/**
 * The frame a pending sprite shows before the first real backend preview
 * lands: its generation input, desaturated and blurred — the source
 * sprite's content for generate, the flattened extract for redraw — so the
 * pending state reads at a glance without needing a spinner overlay. A
 * transparent input yields a transparent placeholder. Blurred via
 * `fastBlur`.
 */
export function createPlaceholderRaster(source: RasterSurface, blurRadius = 12): RasterSurface {
  const desaturated = createRasterSurface(source.width, source.height)
  desaturated.ctx.filter = 'grayscale(1)'
  desaturated.ctx.drawImage(source.canvas, 0, 0)
  desaturated.ctx.filter = 'none'
  return fastBlur(desaturated, blurRadius)
}
