// canvas/resolutionMap.ts
//
// The resolution map: how finely each visible sprite is resolved, relative
// to the coarsest one, painted as flat colours in the sprites' own shapes.
// Pure module: no store access. (@doc docs/frontend/resolution-map.md)

import Konva from 'konva'
import type { CanvasSprite, Document, WorldBounds } from '@/types/canvas'
import { isCompositeEmpty } from '@/canvas/bounds'
import { sceneSources } from '@/canvas/document'
import { spriteWorldRect, spriteWorldTransform } from '@/canvas/geometry'
import { createRasterSurface } from '@/canvas/raster'

/** Coarse to fine: dark blue, purple, red, orange, yellow. */
const RAMP = [
  [13, 8, 135],
  [126, 3, 168],
  [204, 71, 120],
  [248, 149, 64],
  [240, 249, 33],
] as const

export const RESOLUTION_RAMP_CSS = `linear-gradient(to right, ${RAMP.map((c) => `rgb(${c.join(', ')})`).join(', ')})`

/** The ramp spans at least one doubling, so near-equal sprites look alike. */
export const RESOLUTION_MIN_RANGE = 2
/** Longest side of a silhouette, in pixels. */
const SILHOUETTE_MAX = 256
/** Sprites smaller than this on screen (px) are drawn as a dot of this size. */
const MIN_SCREEN_SIZE = 10

interface ResolutionShape {
  sprite: CanvasSprite
  color: string
  silhouette: HTMLCanvasElement
  worldRect: WorldBounds
}

export interface ResolutionMap {
  /** In z-order, bottom first. */
  shapes: ResolutionShape[]
  /** Resolution of the finest sprite, relative to the coarsest (1). */
  maxResolution: number
}

/** Raster pixels per world unit, averaged over both axes. */
function pixelDensity(sprite: CanvasSprite): number {
  return 1 / Math.sqrt(Math.abs(sprite.transform.scaleX * sprite.transform.scaleY))
}

/** The colour of a relative resolution: every doubling is the same step along the ramp. */
export function resolutionColor(resolution: number, maxResolution: number): string {
  const share = Math.log2(resolution) / Math.log2(Math.max(RESOLUTION_MIN_RANGE, maxResolution))
  const position = Math.min(1, Math.max(0, share)) * (RAMP.length - 1)
  const index = Math.min(RAMP.length - 2, Math.floor(position))
  const from = RAMP[index]!
  const to = RAMP[index + 1]!
  const channels = from.map((c, i) => Math.round(c + (to[i]! - c) * (position - index)))
  return `rgb(${channels.join(', ')})`
}

/** The composite's shape, shrunk and filled with one colour. */
function silhouetteOf(sprite: CanvasSprite, color: string): HTMLCanvasElement {
  const { canvas, width, height } = sprite.composite
  const scale = Math.min(1, SILHOUETTE_MAX / Math.max(width, height))
  const surface = createRasterSurface(
    Math.max(1, Math.round(width * scale)),
    Math.max(1, Math.round(height * scale)),
  )
  surface.ctx.drawImage(canvas, 0, 0, surface.width, surface.height)
  surface.ctx.globalCompositeOperation = 'source-in'
  surface.ctx.fillStyle = color
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
  return surface.canvas
}

/** The document's resolution map as it is now. Empty and hidden sprites are left out. */
export function buildResolutionMap(doc: Document): ResolutionMap {
  const sprites = sceneSources(doc).filter(
    (sprite) => sprite.opacity > 0 && !isCompositeEmpty(sprite.composite),
  )
  const densities = sprites.map(pixelDensity)
  const coarsest = Math.min(...densities)
  const maxResolution = sprites.length > 0 ? Math.max(...densities) / coarsest : 1
  return {
    maxResolution,
    shapes: sprites.map((sprite, i) => {
      const color = resolutionColor(densities[i]! / coarsest, maxResolution)
      return {
        sprite,
        color,
        silhouette: silhouetteOf(sprite, color),
        worldRect: spriteWorldRect(sprite),
      }
    }),
  }
}

/** Paint the map as the viewport shows the document. */
export function drawResolutionMap(
  ctx: CanvasRenderingContext2D,
  map: ResolutionMap,
  view: { panX: number; panY: number; zoom: number },
): void {
  const { panX, panY, zoom } = view
  ctx.resetTransform()
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  for (const { sprite, color, silhouette, worldRect } of map.shapes) {
    ctx.globalAlpha = sprite.opacity
    if (Math.max(worldRect.width, worldRect.height) * zoom < MIN_SCREEN_SIZE) {
      ctx.resetTransform()
      ctx.beginPath()
      ctx.arc(
        (worldRect.x + worldRect.width / 2) * zoom + panX,
        (worldRect.y + worldRect.height / 2) * zoom + panY,
        MIN_SCREEN_SIZE / 2,
        0,
        2 * Math.PI,
      )
      ctx.fillStyle = color
      ctx.fill()
      ctx.strokeStyle = 'white'
      ctx.stroke()
      continue
    }
    const matrix = new Konva.Transform([zoom, 0, 0, zoom, panX, panY])
      .multiply(spriteWorldTransform(sprite))
      .getMatrix() as [number, number, number, number, number, number]
    ctx.setTransform(...matrix)
    ctx.drawImage(silhouette, 0, 0, sprite.composite.width, sprite.composite.height)
  }
  ctx.resetTransform()
  ctx.globalAlpha = 1
}
