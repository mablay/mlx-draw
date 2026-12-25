// composables/konvaCache.ts
//
// Shared Konva.Image cache invalidation. After any direct pixel mutation
// on a sprite's content/mask/composite canvas, the live Konva.Image
// bound to that canvas can keep rendering from an internal pixel cache
// — e.g. when a Transformer has been attached to its parent group during
// selection, Konva caches the image for the duration of the gesture and
// subsequent batchDraw()s re-blit the cached pixels instead of the
// mutated source canvas.
//
// clearSpriteImageCache walks every Konva.Image descendant of the
// sprite's group and calls clearCache() on it, then batchDraws the
// layer. Safe to call when the stage is null (no-op) and when the group
// is missing (no-op). Replaces the two duplicate inline copies that used
// to live inside useBrushEngine.

import Konva from 'konva'
import type { SpriteId } from '@/types/canvas'

export function clearSpriteImageCache(stage: Konva.Stage | null, spriteId: SpriteId): void {
  if (!stage) return
  const group = stage.findOne(`.sprite-${spriteId}`) as unknown as Konva.Group | null
  if (!group) return
  for (const child of group.getChildren()) {
    if (child instanceof Konva.Image) child.clearCache()
  }
  group.getLayer()?.batchDraw()
}
