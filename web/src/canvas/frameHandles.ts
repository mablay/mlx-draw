// canvas/frameHandles.ts
//
// The geometry of a frame laid over a sprite on the canvas, shared by
// Expand and Crop: the sprite's rect with a signed extension per side,
// where its outline and its eight handles lie in the world, and what a
// handle drag does to the extension. The frame lives in the sprite's own
// pixels, so every world position goes through the sprite's transform
// (rotation and scale included) and every pointer position comes back
// through its inverse.
//
// (@doc docs/frontend/expand.md#handles, @doc docs/frontend/crop.md#the-frame)
//
// Pure: no store access, no Konva nodes.

import { spriteWorldTransform } from '@/canvas/geometry'
import { clampCrop, sanitizeExtension } from '@/canvas/expandPlan'
import { snapToNearest } from '@/canvas/snapping'
import type { CanvasSprite, SpriteMargins, Transform, Vector2 } from '@/types/canvas'

/** One of the frame's eight handles: four edges, four corners. */
export type FrameHandle =
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'

/** The node name every handle carries; the stage's pointer dispatch skips presses on it. */
export const FRAME_HANDLE_NAME = 'frame-handle'

/** Every handle, edges first. */
export const FRAME_HANDLES: readonly FrameHandle[] = [
  'left',
  'right',
  'top',
  'bottom',
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
]

/** Which sides a handle moves, and in which direction along each local axis: -1 low side, +1 high side, 0 none. */
const HANDLE_AXES: Record<FrameHandle, { x: -1 | 0 | 1; y: -1 | 0 | 1 }> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
  'top-left': { x: -1, y: -1 },
  'top-right': { x: 1, y: -1 },
  'bottom-left': { x: -1, y: 1 },
  'bottom-right': { x: 1, y: 1 },
}

/** The frame's rect in the sprite's own pixels: its rect with the signed `extension` applied. */
function frameLocalRect(
  sprite: CanvasSprite,
  extension: SpriteMargins,
): { x0: number; y0: number; x1: number; y1: number } {
  return {
    x0: -extension.left,
    y0: -extension.top,
    x1: sprite.content.width + extension.right,
    y1: sprite.content.height + extension.bottom,
  }
}

/** The frame's four world corners, clockwise from its top-left in the sprite's frame. */
export function frameCorners(sprite: CanvasSprite, extension: SpriteMargins): Vector2[] {
  const r = frameLocalRect(sprite, extension)
  const world = spriteWorldTransform(sprite)
  return [
    world.point({ x: r.x0, y: r.y0 }),
    world.point({ x: r.x1, y: r.y0 }),
    world.point({ x: r.x1, y: r.y1 }),
    world.point({ x: r.x0, y: r.y1 }),
  ]
}

/** A handle's position in the sprite's own pixels: a frame corner or an edge's midpoint. */
function handleLocalPoint(
  handle: FrameHandle,
  sprite: CanvasSprite,
  extension: SpriteMargins,
): Vector2 {
  const r = frameLocalRect(sprite, extension)
  const { x, y } = HANDLE_AXES[handle]
  const pick = (dir: -1 | 0 | 1, lo: number, hi: number): number =>
    dir < 0 ? lo : dir > 0 ? hi : (lo + hi) / 2
  return { x: pick(x, r.x0, r.x1), y: pick(y, r.y0, r.y1) }
}

/** Every handle's world position. */
export function frameHandlePoints(
  sprite: CanvasSprite,
  extension: SpriteMargins,
): { handle: FrameHandle; point: Vector2 }[] {
  const world = spriteWorldTransform(sprite)
  return FRAME_HANDLES.map((handle) => ({
    handle,
    point: world.point(handleLocalPoint(handle, sprite, extension)),
  }))
}

/** A world point in the sprite's own pixels, through the inverse of its transform. */
export function worldToSpriteLocal(sprite: CanvasSprite, world: Vector2): Vector2 {
  return spriteWorldTransform(sprite).invert().point(world)
}

/**
 * The extension while `handle` is dragged: the sides it moves follow the
 * pointer's travel in the sprite's own pixels since the drag began
 * (`startLocal` to `local`), from the extension the drag began with. A side
 * moved into the sprite (`size`, in its own pixels) stops while enough of
 * the picture is left in the frame, and settles on the sprite's own edge
 * within `tolerance` sprite pixels of it (per axis). Every side is rounded
 * to a whole sprite pixel.
 */
export function dragExtension(
  handle: FrameHandle,
  start: SpriteMargins,
  startLocal: Vector2,
  local: Vector2,
  size: { width: number; height: number },
  tolerance: Vector2,
): SpriteMargins {
  const dx = local.x - startLocal.x
  const dy = local.y - startLocal.y
  const { x, y } = HANDLE_AXES[handle]
  const settle = (side: number, opposite: number, length: number, within: number): number => {
    const held = clampCrop(side, opposite, length)
    return snapToNearest(held, [0], within) ?? held
  }
  const { width, height } = size
  return sanitizeExtension({
    left: x < 0 ? settle(start.left - dx, start.right, width, tolerance.x) : start.left,
    right: x > 0 ? settle(start.right + dx, start.left, width, tolerance.x) : start.right,
    top: y < 0 ? settle(start.top - dy, start.bottom, height, tolerance.y) : start.top,
    bottom: y > 0 ? settle(start.bottom + dy, start.top, height, tolerance.y) : start.bottom,
  })
}

/**
 * The resize cursor for `handle` on screen: the handle's outward direction
 * through the sprite's rotation (and a mirrored axis), to the nearest of
 * the four resize cursors.
 */
export function frameHandleCursor(handle: FrameHandle, transform: Transform): string {
  const { x, y } = HANDLE_AXES[handle]
  const dx = x * Math.sign(transform.scaleX || 1)
  const dy = y * Math.sign(transform.scaleY || 1)
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI + transform.rotation // degrees, screen y down
  const octant = (((Math.round(angle / 45) % 4) + 4) % 4) as 0 | 1 | 2 | 3
  return (['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'] as const)[octant]
}
