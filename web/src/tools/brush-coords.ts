// tools/brush-coords.ts
//
// Pure coordinate transforms for the brush tool. Brush
// interactions map points between three spaces:
//   screen — pixels relative to the stage container's top-left
//   world  — the shared canvas space sprites are positioned in
//   local  — a target node's own space (its raster pixels)
// Konva owns all of the matrix math — including the degrees-vs-radians
// rotation convention — via each node's absolute transform, so nothing here
// hand-rolls matrices: invert the absolute transform for the inward
// direction, apply it directly for the outward one. No rendering, no pointer
// events; fixtures live in src/selfchecks/brush-coords.spec.ts.

import type Konva from 'konva'
import type { Vector2 } from '@/types/canvas'

/**
 * Screen (stage-container-relative) point -> world point, inverting the
 * stage's own pan/zoom transform. Subtract the container's page offset
 * (`container.getBoundingClientRect()`) from a clientX/clientY pair before
 * calling this.
 */
export function screenToWorld(stage: Konva.Stage, screen: Vector2): Vector2 {
  return stage.getAbsoluteTransform().copy().invert().point(screen)
}

export function worldToLocal(target: Konva.Node, world: Vector2): Vector2 {
  const stage = target.getStage()
  const transform = stage ? target.getAbsoluteTransform(stage) : target.getAbsoluteTransform()
  return transform.copy().invert().point(world)
}

export function localToWorld(target: Konva.Node, local: Vector2): Vector2 {
  const stage = target.getStage()
  const transform = stage ? target.getAbsoluteTransform(stage) : target.getAbsoluteTransform()
  return transform.copy().point(local)
}

/** The world-space image of a local-space circle — an ellipse, since Konva transforms compose T·R·S (never sheared, so axis images stay orthogonal). */
export interface WorldEllipse {
  x: number
  y: number
  radiusX: number
  radiusY: number
  rotationDegrees: number
}

/**
 * Map a circle in a node's local space to the ellipse it becomes in world
 * space (excluding the stage's pan/zoom, like localToWorld). Samples the
 * images of the center and the two local axes: under T·R·S the x-axis image
 * gives the ellipse's rotation and radiusX, the y-axis image the radiusY —
 * exactly where a stamp of that radius would land. The brush cursor ring
 * uses this to preview the stroke's true footprint in the hovered target.
 */
export function localCircleToWorldEllipse(
  target: Konva.Node,
  center: Vector2,
  radius: number,
): WorldEllipse {
  const origin = localToWorld(target, center)
  const axisX = localToWorld(target, { x: center.x + radius, y: center.y })
  const axisY = localToWorld(target, { x: center.x, y: center.y + radius })
  return {
    x: origin.x,
    y: origin.y,
    radiusX: Math.hypot(axisX.x - origin.x, axisX.y - origin.y),
    radiusY: Math.hypot(axisY.x - origin.x, axisY.y - origin.y),
    rotationDegrees: (Math.atan2(axisX.y - origin.y, axisX.x - origin.x) * 180) / Math.PI,
  }
}
