// canvas/turn-sprite.ts
//
// The raster ends of 3D Turn (@doc docs/turn-3d.md): the geometry input a
// sprite offers (its depth image and its texture), and the new sprite a turn
// commits. The mesh itself lives in canvas/turn-mesh.ts and the drawing in
// canvas/turn-render.ts; this module only connects them to sprites.

import type { CanvasSprite, Document, RasterSurface } from '@/types/canvas'
import { MAX_AREA_MP } from '@/backend/sizes'
import { isCompositeEmpty } from '@/canvas/bounds'
import { neutralEffects } from '@/canvas/effects'
import { spriteWorldTransform } from '@/canvas/geometry'
import { assembleSprite } from '@/canvas/sprite'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { extractFlattenedClipNative } from '@/canvas/render'
import { randomUuid } from '@/lib/uuid'
import type { SpriteId } from '@/types/canvas'
import type { TurnRenderer } from './turn-render'
import {
  projectedFootprint,
  type LocalRect,
  type TurnCutMode,
  type TurnMesh,
  type TurnPose,
} from './turn-mesh'

const MP = 1024 * 1024

/** What a sprite offers the geometry model, and what the mesh is textured with. */
export interface TurnInput {
  /** RGB from the sprite's raster, alpha from what is visible: the geometry upload. */
  rgba: RasterSurface
  /** The premultiplied pixels the turned mesh shows. */
  texture: RasterSurface
}

/**
 * A non-empty sprite uses only its own raster: the model sees the content
 * (pixels hidden under the mask still give it context), the mesh shows the
 * content through the mask. An empty sprite first takes the flattened canvas
 * inside its rect — the extract is both the depth input and the texture.
 */
export function turnInputFor(doc: Document, sprite: CanvasSprite): TurnInput {
  if (isCompositeEmpty(sprite.composite)) {
    const extract = extractFlattenedClipNative(doc, sprite.id)
    return { rgba: extract, texture: extract }
  }
  const { width, height } = sprite.content
  const rgba = createRasterSurface(width, height)
  const content = sprite.content.ctx.getImageData(0, 0, width, height)
  const composite = sprite.composite.ctx.getImageData(0, 0, width, height)
  for (let i = 3; i < content.data.length; i += 4) content.data[i] = composite.data[i]!
  rgba.ctx.putImageData(content, 0, 0)
  return { rgba, texture: sprite.composite }
}

export function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('png encode failed'))),
      'image/png',
    )
  })
}

/** The turned object rendered at the source's detail: content, mask and where it sits in the source raster. */
export interface TurnedRaster {
  content: RasterSurface
  mask: RasterSurface
  /** Integer rect of the source's local raster the pixels cover. */
  footprint: LocalRect
  /** Output pixels per source raster pixel: 1 unless the size contract's area cap applied. */
  outputScale: number
}

/**
 * Renders the turned object over its projected footprint, one output pixel
 * per source raster pixel (capped by the size contract's maximum area). The
 * pixels come back un-premultiplied as content, with the rendered alpha as
 * the mask — together they composite to exactly what the view showed.
 */
export function renderTurnedRaster(
  renderer: TurnRenderer,
  mesh: TurnMesh,
  pose: TurnPose,
  mode: TurnCutMode,
): TurnedRaster | null {
  const footprint = projectedFootprint(mesh, pose, mode)
  if (!footprint) return null
  const areaCap = Math.sqrt((MAX_AREA_MP * MP) / (footprint.width * footprint.height))
  const sideCap = renderer.maxSide / Math.max(footprint.width, footprint.height)
  const outputScale = Math.min(1, areaCap, sideCap)
  const width = Math.max(1, Math.round(footprint.width * outputScale))
  const height = Math.max(1, Math.round(footprint.height * outputScale))
  const canvas = renderer.render({ pose, mode, highlight: false, view: footprint, width, height })

  const rendered = createRasterSurface(width, height)
  rendered.ctx.drawImage(canvas, 0, 0)
  const pixels = rendered.ctx.getImageData(0, 0, width, height)
  const content = createRasterSurface(width, height)
  const mask = createRasterSurface(width, height)
  const colour = content.ctx.createImageData(width, height)
  const alpha = mask.ctx.createImageData(width, height)
  for (let i = 0; i < pixels.data.length; i += 4) {
    colour.data[i] = pixels.data[i]!
    colour.data[i + 1] = pixels.data[i + 1]!
    colour.data[i + 2] = pixels.data[i + 2]!
    colour.data[i + 3] = 255
    alpha.data[i] = 255
    alpha.data[i + 1] = 255
    alpha.data[i + 2] = 255
    alpha.data[i + 3] = pixels.data[i + 3]!
  }
  content.ctx.putImageData(colour, 0, 0)
  mask.ctx.putImageData(alpha, 0, 0)
  return { content, mask, footprint, outputScale }
}

/**
 * The new sprite of a commit: the turned pixels at the source's transform
 * moved to the footprint's origin. Appearance (name, opacity, effects,
 * visibility) carries over; provenance is null — the pixels are rendered,
 * not generated. An empty source turned the flattened canvas extract, which
 * already shows its neighbours' effects, so its own effects do not carry.
 */
export function buildTurnedSprite(source: CanvasSprite, turned: TurnedRaster): CanvasSprite {
  const { content, mask, footprint, outputScale } = turned
  const origin = spriteWorldTransform(source).point({ x: footprint.x, y: footprint.y })
  return assembleSprite(
    { content, mask, composite: compositeThroughMask(content, mask) },
    {
      id: randomUuid() as SpriteId,
      name: source.name,
      transform: {
        x: origin.x,
        y: origin.y,
        scaleX: source.transform.scaleX / outputScale,
        scaleY: source.transform.scaleY / outputScale,
        rotation: source.transform.rotation,
      },
      opacity: source.opacity,
      effects: isCompositeEmpty(source.composite) ? neutralEffects() : source.effects,
      visible: source.visible,
      status: { kind: 'idle' },
      provenance: null,
    },
  )
}
