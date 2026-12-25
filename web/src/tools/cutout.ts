// tools/cutout.ts
//
// Magic Mask geometry against the session's ONE source sprite: the entity
// mask mapped into a target sprite's own space (`entityStencil`), and the
// cut-out sprite that Copy and Isolate produce (`buildFlattenedCutout`).
// The cut-out's pixels are the flattened scene below the frame rendered in
// the target's space — the adopted sprite at its native size, or the frame
// sprite itself (~1 MP over the frame) for a dragged frame — so one sprite
// carries exactly what the user saw inside the mask.
//
// `buildCutout` turns a stencil plus pixels in some sprite's local space into
// a finished, idle CanvasSprite (every builder, the removal patch included,
// shares one assembler, `assembleCutout`): `content` is the pixels cropped to the
// stencil's footprint bbox at native pixels (no resample), `mask` the soft
// stencil cropped to the same box, and the transform carries that sprite's
// scale and rotation so the crop lands back exactly where its pixels live
// (the crop's top-left projected through the shared Konva-backed world
// transform, canvas/geometry.ts). The composite is built by the shared
// compositing primitive (canvas/raster `compositeThroughMask`) on fresh
// surfaces. Pure module: no store access — the caller owns session state
// and the undo command.

import Konva from 'konva'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { assembleSprite } from '@/canvas/sprite'
import { spriteWorldTransform } from '@/canvas/geometry'
import { mapMaskIntoSpriteSpace, maskFromLuminance, stencilFootprintRect } from '@/canvas/mask'
import { renderScopeInSpriteSpace } from '@/canvas/render'
import type { MagicMaskLiveMask, MagicMaskScope } from '@/composables/magicMaskSteps'
import {
  type CanvasSprite,
  type Document,
  type EntityMaskProvenance,
  type RasterSurface,
  type SpriteId,
  type SpriteProvenance,
  type Transform,
  type WorldBounds,
} from '@/types/canvas'
import { randomUuid } from '@/lib/uuid'

/**
 * The Magic Mask cut-out (Copy, and Isolate's top sprite): the flattened scene below the frame
 * (`renderScopeInSpriteSpace`) rendered in `target`'s local space at the
 * target's native size, masked by the live mask mapped into the same space
 * and intersected with the flattened picture's own alpha (not the target's
 * composite — an empty adopted sprite still cuts what shows through it).
 * The result carries the target's scale and rotation; opacity is 1 because
 * the flatten already applied every opacity. Mask parts outside the
 * target's rect are dropped. Null when nothing painted lies inside the mask.
 */
export function buildFlattenedCutout(
  doc: Document,
  scope: MagicMaskScope,
  liveMask: MagicMaskLiveMask,
  frameSpriteId: SpriteId,
  target: CanvasSprite,
): CanvasSprite | null {
  const flattened = renderScopeInSpriteSpace(doc, frameSpriteId, target.id)
  const stencil = entityStencil(scope, liveMask, target, flattened)
  return buildCutout(target, flattened, stencil, scope.rect, 1)
}

/**
 * The live entity mask in `target`'s own pixel space, intersected with
 * `clip`'s painted alpha (the target's composite by default): soft, the
 * mask's alpha ramp surviving the resample. The decoded mask is grayscale
 * luminance (alpha 255 everywhere), so it is first converted to a
 * real-alpha matte at mask resolution; the mask covers the scope rect,
 * normalized through the mask surface's own dimensions.
 */
export function entityStencil(
  scope: MagicMaskScope,
  liveMask: MagicMaskLiveMask,
  target: CanvasSprite,
  clip: RasterSurface = target.composite,
): RasterSurface {
  const mask = liveMask.surface
  const maskToWorld = new Konva.Transform([
    scope.rect.width / Math.max(1, mask.width),
    0,
    0,
    scope.rect.height / Math.max(1, mask.height),
    scope.rect.x,
    scope.rect.y,
  ])
  const matte = createRasterSurface(mask.width, mask.height)
  maskFromLuminance(matte, mask.canvas, { x: 0, y: 0, width: mask.width, height: mask.height })
  return mapMaskIntoSpriteSpace(target, matte, maskToWorld, clip)
}

/**
 * The Copy builder: `pixels` and `stencil` live in `geometry`'s local
 * space (both geometry-composite-sized). The crop box is the stencil's
 * footprint bbox; `content` is `pixels` cropped to it, `mask` the soft
 * stencil cropped to the same box (its alpha ramp is already real — no
 * luminance conversion). Null when the stencil is empty.
 */
export function buildCutout(
  geometry: CanvasSprite,
  pixels: RasterSurface,
  stencil: RasterSurface,
  frame: WorldBounds,
  opacity: number,
): CanvasSprite | null {
  const crop = stencilFootprintRect(stencil)
  if (!crop) return null
  return assembleCutout(
    geometry,
    cropSurface(pixels, crop),
    cropSurface(stencil, crop),
    crop,
    entityMaskProvenance(frame),
    opacity,
  )
}

/** The cut-out's provenance: the frame rect the entity was selected in. */
function entityMaskProvenance(frame: WorldBounds): EntityMaskProvenance {
  return { mode: 'entityMask', frame: { ...frame } }
}

/** A fresh surface holding `source`'s pixels inside `crop`. */
function cropSurface(
  source: RasterSurface,
  crop: { x: number; y: number; width: number; height: number },
): RasterSurface {
  const out = createRasterSurface(crop.width, crop.height)
  out.ctx.drawImage(
    source.canvas,
    crop.x,
    crop.y,
    crop.width,
    crop.height,
    0,
    0,
    crop.width,
    crop.height,
  )
  out.markDirty()
  return out
}

/**
 * The shared assembler (the cut-outs and the removal patch): `content` and
 * `mask` (same size) become an idle sprite whose top-left sits at
 * `origin`, given in `geometry`'s local pixels. The transform carries
 * `geometry`'s scale and rotation with the position projected from
 * `origin` through `geometry`'s world matrix, and the sprite records the
 * caller's provenance.
 */
export function assembleCutout(
  geometry: CanvasSprite,
  content: RasterSurface,
  mask: RasterSurface,
  origin: { x: number; y: number },
  provenance: SpriteProvenance,
  opacity: number,
): CanvasSprite {
  // The write funnel's compositing, on fresh surfaces — no Konva cache
  // invalidation is needed yet.
  const composite = compositeThroughMask(content, mask)

  // Position: the origin projected from geometry-local space through the
  // geometry sprite's shared Konva-backed world transform.
  const world = spriteWorldTransform(geometry).point(origin)
  const transform: Transform = {
    x: world.x,
    y: world.y,
    scaleX: geometry.transform.scaleX,
    scaleY: geometry.transform.scaleY,
    rotation: geometry.transform.rotation,
  }

  return assembleSprite(
    { content, mask, composite },
    {
      id: randomUuid() as SpriteId,
      name: null,
      transform,
      opacity,
      visible: true,
      status: { kind: 'idle' },
      provenance,
    },
  )
}
