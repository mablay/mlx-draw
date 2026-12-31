// canvas/geometry.ts
//
// Sprite geometry: identity transforms, world matrices, and world-space
// rectangles. Matrices are computed through throwaway Konva groups so the
// projection matches the live stage's T·R·S·Sk order exactly — never
// hand-rolled TRS math. Pure module: no store access.
// (@doc docs/frontend/canvas-operations.md#geometry-and-spaces)

import Konva from 'konva'
import type { CanvasSprite, SpriteId, Transform, WorldBounds } from '@/types/canvas'

export function identityTransform(): Transform {
  return { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
}

/**
 * The sprite's world matrix (transform incl. rotation), computed through a
 * throwaway Konva group — the same projection contentBounds and
 * selectedContentBounds use for their corner math.
 */
function spriteWorldMatrix(sprite: CanvasSprite): readonly number[] {
  const group = new Konva.Group({
    x: sprite.transform.x,
    y: sprite.transform.y,
    scaleX: sprite.transform.scaleX,
    scaleY: sprite.transform.scaleY,
    rotation: sprite.transform.rotation,
  })
  const matrix = group.getAbsoluteTransform().getMatrix()
  group.destroy()
  return matrix
}

/**
 * The sprite's world transform as a FRESH mutable Konva.Transform — for
 * point projection and matrix composition. Fresh per call: a mutable
 * transform instance (inverted or multiplied-in-place) must never be
 * shared across callers or sprites.
 */
export function spriteWorldTransform(sprite: CanvasSprite): Konva.Transform {
  return new Konva.Transform([...spriteWorldMatrix(sprite)])
}

/** Running min/max accumulator for projected-corner folds (`any` — whether anything was folded). */
export interface BoundsFold {
  minX: number
  minY: number
  maxX: number
  maxY: number
  any: boolean
}

export function newBoundsFold(): BoundsFold {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, any: false }
}

/**
 * Expand `fold` with the four corners of a sprite-local rectangle — a
 * raster rect, a sampled footprint, or a crop box — projected through the
 * sprite's fresh Konva-backed world matrix. The one corner-projection
 * shared by `spriteWorldRect` and the bounds passes; Konva's `point` does
 * the arithmetic (never hand-rolled TRS math).
 */
export function foldProjectedRect(
  fold: BoundsFold,
  sprite: CanvasSprite,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const transform = spriteWorldTransform(sprite)
  for (const [cx, cy] of [
    [x, y],
    [x + width, y],
    [x, y + height],
    [x + width, y + height],
  ] as const) {
    const p = transform.point({ x: cx, y: cy })
    if (p.x < fold.minX) fold.minX = p.x
    if (p.y < fold.minY) fold.minY = p.y
    if (p.x > fold.maxX) fold.maxX = p.x
    if (p.y > fold.maxY) fold.maxY = p.y
  }
  fold.any = true
}

/** Keeps a world side positive when a sprite has no extent on an axis. */
const MIN_WORLD_SIDE = 1e-9

/**
 * The fold's exact world rect. Never rounded: world units carry no
 * resolution, so a rect may span any fraction of one
 * (@doc docs/frontend/scale-free-canvas.md).
 */
export function foldBounds(fold: BoundsFold): WorldBounds {
  return {
    x: fold.minX,
    y: fold.minY,
    width: Math.max(MIN_WORLD_SIDE, fold.maxX - fold.minX),
    height: Math.max(MIN_WORLD_SIDE, fold.maxY - fold.minY),
  }
}

/**
 * Axis-aligned world rect of the sprite's FULL composite raster — all four
 * transformed corners projected through the sprite's world matrix (the
 * `contentBounds` pattern), so a rotated raster yields the bounding rect of
 * its corners, transparent margins included. The Magic Mask session uses it
 * to adopt a selected sprite's rect as a new frame at activation.
 */
export function spriteWorldRect(sprite: CanvasSprite): WorldBounds {
  const fold = newBoundsFold()
  foldProjectedRect(fold, sprite, 0, 0, sprite.composite.width, sprite.composite.height)
  return foldBounds(fold)
}

/**
 * How far (in the container's own raster pixels) a sprite may stick out and
 * still count as inside: flush edges survive projection rounding, and less
 * than half a pixel is never visible.
 */
const INSIDE_TOLERANCE_PX = 0.5

/**
 * The sprites whose full raster rect lies inside the container's, edges
 * included; the container itself is left out. Only placement counts, so
 * empty sprites are found like any other. Corners are compared in the
 * container's own space, which makes the test exact for rotated and
 * mirrored sprites on either side.
 */
export function spritesInside(
  container: CanvasSprite,
  sprites: readonly CanvasSprite[],
): SpriteId[] {
  const toContainer = spriteWorldTransform(container).invert()
  const maxX = container.composite.width + INSIDE_TOLERANCE_PX
  const maxY = container.composite.height + INSIDE_TOLERANCE_PX
  return sprites
    .filter((sprite) => {
      if (sprite.id === container.id) return false
      const toWorld = spriteWorldTransform(sprite)
      const { width, height } = sprite.composite
      return [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: 0, y: height },
        { x: width, y: height },
      ].every((corner) => {
        const p = toContainer.point(toWorld.point(corner))
        return (
          p.x >= -INSIDE_TOLERANCE_PX && p.x <= maxX && p.y >= -INSIDE_TOLERANCE_PX && p.y <= maxY
        )
      })
    })
    .map((sprite) => sprite.id)
}

// ---------------------------------------------------------------------------
// Live Konva node snapshots
// ---------------------------------------------------------------------------

/** One sprite's transform transition: the gesture-start and gesture-end snapshots. */
export interface TransformSnapshot {
  spriteId: SpriteId
  before: Transform
  after: Transform
}

/**
 * Read a sprite Konva node's current placement into a plain Transform —
 * the gesture boundary format the `sprite-transform` action payloads and
 * the `transformSprites` command both consume. Snapshots are plain data,
 * so callers must copy any gesture-scoped buffer they hand on (the
 * command factory copies again).
 */
export function snapshotTransform(node: Konva.Node): Transform {
  return {
    x: node.x(),
    y: node.y(),
    scaleX: node.scaleX(),
    scaleY: node.scaleY(),
    rotation: node.rotation(),
  }
}
