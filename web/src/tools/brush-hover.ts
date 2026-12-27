// tools/brush-hover.ts
//
// The sprite a brush pointer paints on — the one definition shared by the
// brush tool's stroke and every hover affordance (the cursor ring and the live
// preview, which also feeds the mask view tint), so they always show the sprite a
// pointerdown would paint on (@doc docs/frontend/brush-live-preview.md#hover-and-stroke).
//
// With nothing selected it is the sprite hit under the pointer (stage
// intersection, walked up to the nearest `sprite-<id>` group). With a
// selection, sprites that are not selected are never painted: the target
// is the topmost visible selected sprite whose raster contains the
// pointer; outside all of them it is the one selected sprite when exactly
// one is selected (a stroke may start beside it and is clipped to its
// edges), and nothing otherwise. `resolveBrushHover` adds where in that
// sprite's local raster the pointer sits and the brush radius there.

import type Konva from 'konva'
import { spriteNode, walkUpForSpriteId } from '@/tools/sprite-node'
import { isTextSprite } from '@/canvas/document'
import {
  brushRadiusInLocalPixels,
  isMaskMode,
  type BrushPaintMode,
  type BrushSettings,
} from '@/types/brush'
import type { CanvasSprite, RasterSurface, SpriteId, Vector2 } from '@/types/canvas'
import { screenToWorld, worldToLocal } from '@/tools/brush-coords'

export interface HoveredSprite {
  sprite: CanvasSprite
  /** The sprite's live group node — its transform maps local raster space to world. */
  node: Konva.Group
}

export interface BrushHover extends HoveredSprite {
  /** The pointer in the sprite's local raster space. */
  local: Vector2
  /** The raster the current paint mode writes (content, or the mask for mask modes). */
  raster: RasterSurface
  /** The brush radius in that raster's pixels. */
  radius: number
}

/** The sprite hit under a container-relative screen point, or null over empty canvas. */
function spriteUnderPointer(
  stage: Konva.Stage,
  screen: Vector2,
  sprites: readonly CanvasSprite[],
): HoveredSprite | null {
  const id = walkUpForSpriteId(stage.getIntersection(screen))
  if (!id) return null
  const sprite = sprites.find((s) => s.id === id)
  if (!sprite) return null
  const node = spriteNode(stage, sprite.id)
  if (!node) return null
  return { sprite, node }
}

/**
 * The sprite a brush stroke pressed at a container-relative screen point
 * paints on (see the header), or null where a press paints nothing.
 * `sprites` is in z-order, bottom first.
 */
export function brushSpriteAt(
  stage: Konva.Stage,
  screen: Vector2,
  sprites: readonly CanvasSprite[],
  selectedIds: ReadonlySet<SpriteId>,
): HoveredSprite | null {
  if (selectedIds.size === 0) return spriteUnderPointer(stage, screen, sprites)
  const world = screenToWorld(stage, screen)
  const selected: HoveredSprite[] = []
  for (const sprite of sprites) {
    if (!selectedIds.has(sprite.id)) continue
    const node = spriteNode(stage, sprite.id)
    if (node?.isVisible()) selected.push({ sprite, node })
  }
  for (let i = selected.length - 1; i >= 0; i--) {
    const candidate = selected[i]!
    const local = worldToLocal(candidate.node, world)
    const { width, height } = candidate.sprite.content
    if (local.x >= 0 && local.y >= 0 && local.x < width && local.y < height) return candidate
  }
  return selectedIds.size === 1 && selected.length === 1 ? selected[0]! : null
}

/** The brush's hover state at a screen point, or null where a stroke would not land. */
export function resolveBrushHover(
  stage: Konva.Stage,
  screen: Vector2,
  sprites: readonly CanvasSprite[],
  selectedIds: ReadonlySet<SpriteId>,
  mode: BrushPaintMode,
  settings: BrushSettings,
): BrushHover | null {
  const hovered = brushSpriteAt(stage, screen, sprites, selectedIds)
  if (!hovered) return null
  // A text box takes mask strokes only (@doc docs/frontend/text-boxes.md#what-a-text-box-allows).
  if (!isMaskMode(mode) && isTextSprite(hovered.sprite)) return null
  const raster = isMaskMode(mode) ? hovered.sprite.mask : hovered.sprite.content
  return {
    ...hovered,
    local: worldToLocal(hovered.node, screenToWorld(stage, screen)),
    raster,
    radius: brushRadiusInLocalPixels(settings, raster),
  }
}
