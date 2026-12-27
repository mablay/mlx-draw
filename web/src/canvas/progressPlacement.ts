// canvas/progressPlacement.ts
//
// Where the generation progress indicator goes on screen
// (@doc docs/frontend/job-effects.md#progress). Pure screen-pixel math.

export interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

interface Size {
  width: number
  height: number
}

/** Space to the sprite's edge, the window's edge and the panel. */
const GAP = 8

/**
 * Top-left corner of a box of `size`, centred just below `sprite`. Kept
 * inside the viewport and above `obstacle` (the Generation Panel) where the
 * two would overlap, which moves it up into the picture. Null while the
 * sprite is out of view.
 */
export function placeBelow(
  sprite: ScreenRect,
  size: Size,
  viewport: Size,
  obstacle: ScreenRect | null,
): { x: number; y: number } | null {
  const outOfView =
    sprite.x >= viewport.width ||
    sprite.y >= viewport.height ||
    sprite.x + sprite.width <= 0 ||
    sprite.y + sprite.height <= 0
  if (outOfView) return null
  const centred = sprite.x + (sprite.width - size.width) / 2
  const x = Math.max(GAP, Math.min(centred, viewport.width - size.width - GAP))
  const below = sprite.y + sprite.height + GAP
  let y = Math.min(below, viewport.height - size.height - GAP)
  const besideObstacle =
    obstacle === null || x + size.width <= obstacle.x || x >= obstacle.x + obstacle.width
  if (!besideObstacle && y + size.height > obstacle.y - GAP) {
    y = obstacle.y - GAP - size.height
  }
  return { x: Math.round(x), y: Math.round(Math.max(GAP, y)) }
}
