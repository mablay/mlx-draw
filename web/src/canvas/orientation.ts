// canvas/orientation.ts
//
// Keeps a sprite's own top edge the topmost one on the canvas: the transform
// a gesture leaves behind is rewritten as a tilt of at most 45°, an optional
// left-right mirror, and whole quarter turns moved into the rasters. The
// picture on the canvas stays exactly the same. Pure module: no store access.
// (@doc docs/frontend/canvas-operations.md#geometry-and-spaces)

import Konva from 'konva'
import type { RasterSurface, SpriteMargins, Transform } from '@/types/canvas'
import { createRasterSurface } from '@/canvas/raster'

/** Clockwise quarter turns of a raster. */
export type QuarterTurns = 0 | 1 | 2 | 3

/** The largest tilt a sprite keeps, in degrees; the slack absorbs rounding at exactly 45°. */
const MAX_TILT = 45 + 1e-6

interface UprightPlacement {
  transform: Transform
  /** Turns the rasters need for `transform` to show the same picture. */
  turns: QuarterTurns
}

/** An angle in degrees, wrapped into [-180, 180). */
function wrapDegrees(degrees: number): number {
  return ((((degrees + 180) % 360) + 360) % 360) - 180
}

function quarterTurns(count: number): QuarterTurns {
  return (((count % 4) + 4) % 4) as QuarterTurns
}

/**
 * The same placement with a positive vertical scale, so that the rotation
 * alone tells where the sprite's own top edge points. A left-right mirror
 * comes out of Konva as an upside-down mirror turned by 180°.
 */
export function withTopEdgeRotation(transform: Transform): Transform {
  if (transform.scaleY >= 0) return { ...transform }
  return {
    ...transform,
    scaleX: -transform.scaleX,
    scaleY: -transform.scaleY,
    rotation: wrapDegrees(transform.rotation + 180),
  }
}

/** The placement of a `width` × `height` raster rewritten so that its topmost edge is its own top. */
export function uprightPlacement(
  transform: Transform,
  width: number,
  height: number,
): UprightPlacement {
  const placed = withTopEdgeRotation(transform)
  const angle = wrapDegrees(placed.rotation)
  const quarters = Math.abs(angle) <= MAX_TILT ? 0 : Math.round(angle / 90)
  if (quarters === 0) return { transform: placed, turns: 0 }

  // Behind a mirror the raster has to turn the other way round.
  const mirrored = placed.scaleX < 0
  const turns = quarterTurns(mirrored ? -quarters : quarters)
  const sideways = turns % 2 === 1
  const across = Math.abs(sideways ? placed.scaleY : placed.scaleX)
  const scaleX = mirrored ? -across : across
  const scaleY = Math.abs(sideways ? placed.scaleX : placed.scaleY)
  const rotation = angle - quarters * 90

  // The old raster origin's place in the turned raster must stay where it was.
  const origin = {
    0: { x: 0, y: 0 },
    1: { x: height, y: 0 },
    2: { x: width, y: height },
    3: { x: 0, y: width },
  }[turns]
  const linear = new Konva.Transform()
  linear.rotate(Konva.Util.degToRad(rotation))
  linear.scale(scaleX, scaleY)
  const shift = linear.point(origin)
  return {
    transform: { x: placed.x - shift.x, y: placed.y - shift.y, scaleX, scaleY, rotation },
    turns,
  }
}

/** A new surface with the pixels turned clockwise; pixels only move, none is resampled. */
export function turnRaster(source: RasterSurface, turns: QuarterTurns): RasterSurface {
  const { width, height } = source
  const turned =
    turns % 2 === 1 ? createRasterSurface(height, width) : createRasterSurface(width, height)
  const { ctx } = turned
  ctx.imageSmoothingEnabled = false
  if (turns === 1) ctx.setTransform(0, 1, -1, 0, height, 0)
  else if (turns === 2) ctx.setTransform(-1, 0, 0, -1, width, height)
  else if (turns === 3) ctx.setTransform(0, -1, 1, 0, 0, width)
  ctx.drawImage(source.canvas, 0, 0)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.imageSmoothingEnabled = true
  turned.markDirty()
  return turned
}

/** Per-side margins around a raster, following it through a clockwise turn. */
export function turnMargins(margins: SpriteMargins, turns: QuarterTurns): SpriteMargins {
  const { left, top, right, bottom } = margins
  if (turns === 1) return { left: bottom, top: left, right: top, bottom: right }
  if (turns === 2) return { left: right, top: bottom, right: left, bottom: top }
  if (turns === 3) return { left: top, top: right, right: bottom, bottom: left }
  return { left, top, right, bottom }
}

/** The turn that takes `turns` back. */
export function inverseTurns(turns: QuarterTurns): QuarterTurns {
  return quarterTurns(-turns)
}
