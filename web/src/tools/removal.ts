// tools/removal.ts
//
// Magic Mask object removal, the pure builder
// (@doc docs/object-removal.md): the selection is filled with the picture's
// own continuation (Big-LaMa on the backend,
// @doc docs/backend/inpainting.md) and the fill lands in a patch sprite
// above the source. No store access and no transport: the caller owns the
// session, posts the request and commits the command.
//
// The steps, all in the target's own pixel space (the adopted sprite at
// native size, or the frame sprite at about 1 MP for a dragged frame):
//
// - `prepareRemoval` once, when the grow step opens: the stencil Copy uses
//   (the live mask intersected with the flattened picture) and the
//   flattened picture itself.
// - `removalPreview` live while the sliders move: the change mask on a
//   reduced copy, placed in the world for the session tint.
// - `planRemoval` at apply (@doc docs/object-removal.md#the-hole-and-the-fade):
//   the change mask at full resolution
//   (@doc docs/frontend/redraw-change-mask.md#the-band) with no border
//   padding. The fade is the change mask itself and the hole is every
//   pixel where it is above 0, so a soft matte's fringe stays inside the
//   hole even where it reaches past the band. The crop sent to the
//   backend is the hole's box plus 1.5× the object's box on each side,
//   clamped to the target.
// - `removeRequest`: the crop's picture and its hole as two PNGs.
// - `buildRemovalPatch`: the backend's filled crop becomes an idle sprite
//   whose content is the fill, whose mask is the fade, cropped to the
//   fade's footprint. Its composite is the straight blend over the source
//   (fill × fade): LaMa answers a complete fill, so partial values apply
//   only once.
//
// The change mask is only computed where it can be non-zero: the object's
// footprint widened by the band's reach, clamped to the target. Clipping at
// the target's rect is reported exactly as on the whole raster, because the
// working box only stops short of the reach where the target ends.

import { spriteWorldTransform } from '@/canvas/geometry'
import {
  buildChangeMask,
  isBandClipped,
  surfaceUserMask,
  type ChangeMask,
} from '@/canvas/changeMask'
import { stencilFootprintRect } from '@/canvas/mask'
import { createRasterSurface } from '@/canvas/raster'
import { renderScopeInSpriteSpace } from '@/canvas/render'
import { canvasToBlob } from '@/composables/useDownloadBlob'
import type { MagicMaskLiveMask, MagicMaskScope } from '@/composables/magicMaskSteps'
import { assembleCutout, entityStencil } from '@/tools/cutout'
import type {
  CanvasSprite,
  Document,
  ObjectRemovalProvenance,
  RasterSurface,
  RedrawBand,
  SpriteId,
  Transform,
  WorldBounds,
} from '@/types/canvas'

/** A pixel box in the target's own space. */
interface PixelBox {
  x: number
  y: number
  width: number
  height: number
}

/** The grow step's settings: % of the object's longer side, like the redraw band. */
export interface RemovalSettings {
  grow: number
  fade: number
}

/** The grow step's starting values. */
export const DEFAULT_REMOVAL_SETTINGS: Readonly<RemovalSettings> = { grow: 3, fade: 3 }

/** The live preview's longest side, in pixels (the redraw tint's size). */
const PREVIEW_MAX_SIDE = 256

/** Context around the hole, on each side, as a multiple of the object's box. */
const CONTEXT_FACTOR = 1.5

/**
 * What a removal needs from the session, computed once when the grow step
 * opens. Every raster is target-sized and in the target's local pixels.
 */
export interface RemovalBasis {
  target: CanvasSprite
  /** The frame rect the object was selected in (world). */
  frame: WorldBounds
  /** The scope below the frame, flattened into the target's space. */
  flattened: RasterSurface
  /** Copy's stencil: the live mask intersected with the flattened alpha. */
  stencil: RasterSurface
  /** The stencil's footprint: the object's box. */
  object: PixelBox
}

/** The live tint: the change mask at preview resolution and its world placement. */
export interface RemovalPreview {
  mask: RasterSurface
  transform: Transform
  /** The band is cut off at the target's rect: the hint suggests a larger frame. */
  clipped: boolean
}

/** A removal resolved at full resolution for one setting of the sliders. */
export interface RemovalPlan {
  basis: RemovalBasis
  settings: RemovalSettings
  /** The box the change mask was computed in. */
  region: PixelBox
  /** The change mask over `region`. */
  change: ChangeMask
  /** The fade over `region`: white, alpha = change, at least 1 wherever change > 0. */
  fade: RasterSurface
  /** The hole's box: the fade's footprint, and the patch's rect. */
  hole: PixelBox
  /** The box sent to the backend: the hole plus context, clamped to the target. */
  crop: PixelBox
  clipped: boolean
}

/**
 * The removal basis for `target`, or null when nothing painted lies inside
 * the mask. The stencil and the flattened picture are Copy's.
 */
export function prepareRemoval(
  doc: Document,
  scope: MagicMaskScope,
  liveMask: MagicMaskLiveMask,
  frameSpriteId: SpriteId,
  target: CanvasSprite,
): RemovalBasis | null {
  const flattened = renderScopeInSpriteSpace(doc, frameSpriteId, target.id)
  const stencil = entityStencil(scope, liveMask, target, flattened)
  return removalBasis(target, scope.rect, flattened, stencil)
}

/**
 * The basis from rasters already in `target`'s space (both target-sized),
 * or null when the stencil is empty.
 */
export function removalBasis(
  target: CanvasSprite,
  frame: WorldBounds,
  flattened: RasterSurface,
  stencil: RasterSurface,
): RemovalBasis | null {
  const object = stencilFootprintRect(stencil)
  if (!object) return null
  return { target, frame: { ...frame }, flattened, stencil, object }
}

/**
 * The change mask `planRemoval` would build, computed on a copy of the
 * working box reduced to `PREVIEW_MAX_SIDE` on its longest side so it can
 * follow the sliders. Its transform places it where the patch's mask lands
 * (the target's rotation, its scale divided by the reduction).
 */
export function removalPreview(basis: RemovalBasis, settings: RemovalSettings): RemovalPreview {
  const { target, stencil } = basis
  const region = workingRegion(basis, settings)
  const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(region.width, region.height))
  const width = Math.max(1, Math.round(region.width * scale))
  const height = Math.max(1, Math.round(region.height * scale))
  const small = createRasterSurface(width, height)
  small.ctx.imageSmoothingQuality = 'high'
  small.ctx.drawImage(
    stencil.canvas,
    region.x,
    region.y,
    region.width,
    region.height,
    0,
    0,
    width,
    height,
  )
  const change = buildChangeMask(surfaceUserMask(small), width, height, band(settings), 0)
  const world = spriteWorldTransform(target).point({ x: region.x, y: region.y })
  return {
    mask: fadeSurface(change),
    transform: {
      x: world.x,
      y: world.y,
      scaleX: (target.transform.scaleX * region.width) / width,
      scaleY: (target.transform.scaleY * region.height) / height,
      rotation: target.transform.rotation,
    },
    clipped: isBandClipped(change),
  }
}

/** The removal at full resolution, or null when the change mask is empty. */
export function planRemoval(basis: RemovalBasis, settings: RemovalSettings): RemovalPlan | null {
  const { target, stencil, object } = basis
  const region = workingRegion(basis, settings)
  const change = buildChangeMask(
    surfaceUserMask(stencil, region),
    region.width,
    region.height,
    band(settings),
    0,
  )
  const local = positiveBox(change)
  if (!local) return null
  const hole = { ...local, x: local.x + region.x, y: local.y + region.y }
  const crop = clampBox(
    {
      x: hole.x - CONTEXT_FACTOR * object.width,
      y: hole.y - CONTEXT_FACTOR * object.height,
      width: hole.width + 2 * CONTEXT_FACTOR * object.width,
      height: hole.height + 2 * CONTEXT_FACTOR * object.height,
    },
    target.content.width,
    target.content.height,
  )
  return {
    basis,
    settings: { ...settings },
    region,
    change,
    fade: fadeSurface(change),
    hole,
    crop,
    clipped: isBandClipped(change),
  }
}

/**
 * The backend request for `plan`: the crop of the flattened picture and
 * its hole (the fade placed in the crop; the backend counts every alpha
 * above 0 as hole), both PNGs at the crop's size.
 */
export async function removeRequest(plan: RemovalPlan): Promise<{ image: Blob; hole: Blob }> {
  const { basis, crop, region, fade } = plan
  const image = createRasterSurface(crop.width, crop.height)
  image.ctx.drawImage(basis.flattened.canvas, -crop.x, -crop.y)
  const hole = createRasterSurface(crop.width, crop.height)
  hole.ctx.drawImage(fade.canvas, region.x - crop.x, region.y - crop.y)
  const [imageBlob, holeBlob] = await Promise.all([pngBlob(image), pngBlob(hole)])
  return { image: imageBlob, hole: holeBlob }
}

/**
 * The patch sprite from the backend's filled crop (a PNG at the crop's
 * size): content is the fill, mask the fade, both cropped to the hole's
 * box; the transform carries the target's scale and rotation through the
 * shared assembler. Opacity is 1, because the flattened picture already
 * applied every opacity. Throws when the fill is not at the crop's size.
 */
export async function buildRemovalPatch(plan: RemovalPlan, fill: Blob): Promise<CanvasSprite> {
  const { basis, crop, hole, region, fade, settings } = plan
  const bitmap = await createImageBitmap(fill)
  try {
    if (bitmap.width !== crop.width || bitmap.height !== crop.height) {
      throw new Error(
        `removal fill is ${bitmap.width}×${bitmap.height}, expected ${crop.width}×${crop.height}`,
      )
    }
    const content = createRasterSurface(hole.width, hole.height)
    content.ctx.drawImage(bitmap, crop.x - hole.x, crop.y - hole.y)
    content.markDirty()
    const mask = createRasterSurface(hole.width, hole.height)
    mask.ctx.drawImage(fade.canvas, region.x - hole.x, region.y - hole.y)
    mask.markDirty()
    const provenance: ObjectRemovalProvenance = {
      mode: 'objectRemoval',
      frame: { ...basis.frame },
      grow: settings.grow,
      fade: settings.fade,
    }
    return assembleCutout(basis.target, content, mask, hole, provenance, 1)
  } finally {
    bitmap.close()
  }
}

function band(settings: RemovalSettings): RedrawBand {
  return { grow: settings.grow, fade: settings.fade, protect: false, edge: 0 }
}

/**
 * Where the change mask can be non-zero: the object's footprint (which
 * holds every stencil pixel that counts, and so the fully set region the
 * band is measured from) widened by the band's reach plus a pixel, clamped
 * to the target. The reach is resolved against the footprint's longer
 * side, an upper bound of the fully set region's.
 */
function workingRegion(basis: RemovalBasis, settings: RemovalSettings): PixelBox {
  const { object, target } = basis
  const longer = Math.max(object.width, object.height)
  const reach =
    Math.ceil(((Math.max(0, settings.grow) + Math.max(0, settings.fade)) / 100) * longer) + 1
  return clampBox(
    {
      x: object.x - reach,
      y: object.y - reach,
      width: object.width + 2 * reach,
      height: object.height + 2 * reach,
    },
    target.content.width,
    target.content.height,
  )
}

/** `box` rounded outwards to whole pixels and clamped to a `width`×`height` raster. */
function clampBox(box: PixelBox, width: number, height: number): PixelBox {
  const x0 = Math.max(0, Math.floor(box.x))
  const y0 = Math.max(0, Math.floor(box.y))
  const x1 = Math.min(width, Math.ceil(box.x + box.width))
  const y1 = Math.min(height, Math.ceil(box.y + box.height))
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) }
}

/** The bounding box of the change mask's non-zero values, or null when there are none. */
function positiveBox(mask: ChangeMask): PixelBox | null {
  let minX = mask.width
  let minY = mask.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < mask.height; y++) {
    const row = y * mask.width
    for (let x = 0; x < mask.width; x++) {
      if ((mask.values[row + x] ?? 0) > 0) {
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

/**
 * The change mask as a real-alpha surface (white, alpha = value). Any
 * value above 0 keeps an alpha of at least 1, so the hole the backend
 * reads from the alpha is exactly change > 0, and the patch's mask covers
 * all of it.
 */
function fadeSurface(mask: ChangeMask): RasterSurface {
  const surface = createRasterSurface(mask.width, mask.height)
  const image = surface.ctx.createImageData(mask.width, mask.height)
  const data = image.data
  for (let i = 0; i < mask.values.length; i++) {
    const v = mask.values[i] ?? 0
    data[i * 4] = 255
    data[i * 4 + 1] = 255
    data[i * 4 + 2] = 255
    data[i * 4 + 3] = v > 0 ? Math.max(1, Math.round(v * 255)) : 0
  }
  surface.ctx.putImageData(image, 0, 0)
  surface.markDirty()
  return surface
}

async function pngBlob(surface: RasterSurface): Promise<Blob> {
  const blob = await canvasToBlob(surface.canvas, 'image/png')
  if (!blob) throw new Error('removal: PNG encode failed')
  return blob
}
