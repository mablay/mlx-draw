// canvas/snapping.ts
//
// Snapping on one axis: whether a dragged position lies close enough to one
// of a list of targets to settle on it. The caller chooses the axis, its
// unit and the targets, and learns which target was hit. Pure: no store
// access, no Konva nodes.

/** How close to a target a dragged position settles on it, in screen px. */
const SNAP_DISTANCE_PX = 8

/**
 * The snap distance in the units of an axis drawn at `scale` world units
 * per unit (a mirrored axis has a negative scale) under the stage's `zoom`:
 * the same distance on screen at every zoom and scale. 0 when the axis has
 * no extent on screen.
 */
export function snapTolerance(zoom: number, scale = 1): number {
  const screenPerUnit = Math.abs(zoom * scale)
  return screenPerUnit > 0 ? SNAP_DISTANCE_PX / screenPerUnit : 0
}

/** The target nearest to `value` within `tolerance` (inclusive), or null when none is. */
export function snapToNearest(
  value: number,
  targets: readonly number[],
  tolerance: number,
): number | null {
  let nearest: number | null = null
  let best = tolerance
  for (const target of targets) {
    const distance = Math.abs(value - target)
    if (distance < best || (nearest === null && distance === best)) {
      nearest = target
      best = distance
    }
  }
  return nearest
}
