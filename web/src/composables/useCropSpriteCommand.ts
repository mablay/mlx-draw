// composables/useCropSpriteCommand.ts
//
// Single construction path for the `cropSprite` command
// (@doc docs/frontend/crop.md#the-result), reached through the `sprite-crop`
// action. The sprite keeps its id, name, order, group, opacity, effects and
// provenance; only its rasters, its transform and its blur (held in raster
// pixels) change. The old surfaces are kept by identity: the crop replaces
// them, so nothing writes to them until undo puts them back.
//
// Selection is preserved (no declared policy).

import { cropRaster, planCrop } from '@/canvas/crop'
import type { SpriteId, SpriteMargins } from '@/types/canvas'
import { createCommandId, type CropSpriteCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'
import { useExpandFrame } from './useExpandFrame'

/** Null when the sprite is missing or a text box, or when `cut` removes nothing or too much. */
export function createCropSpriteCommand(
  id: SpriteId,
  cut: SpriteMargins,
): CropSpriteCommand | null {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === id)
  if (!sprite || sprite.status.kind !== 'idle' || sprite.text !== null) return null
  const plan = planCrop(sprite, cut)
  if (!plan) return null

  const before = {
    content: sprite.content,
    mask: sprite.mask,
    transform: { ...sprite.transform },
    blur: sprite.effects.blur,
  }
  const after = {
    content: cropRaster(sprite.content, plan),
    mask: cropRaster(sprite.mask, plan),
    transform: plan.transform,
    blur: plan.blur,
  }
  const apply = (state: typeof before): void => {
    const doc = useDocumentStore()
    doc.replaceSpriteRasters(id, state.content, state.mask)
    doc.applyTransforms([{ spriteId: id, transform: state.transform }])
    doc.setEffect(id, 'blur', state.blur)
    // An Expand frame is measured in the replaced pixels.
    const frame = useExpandFrame()
    if (frame.frame.value?.spriteId === id) frame.reset()
  }

  return {
    id: createCommandId(),
    kind: 'cropSprite',
    spriteId: id,
    contentBefore: before.content,
    maskBefore: before.mask,
    contentAfter: after.content,
    maskAfter: after.mask,
    transformBefore: before.transform,
    transformAfter: after.transform,
    blurBefore: before.blur,
    blurAfter: after.blur,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [id],
    exec: () => apply(after),
    undo: () => apply(before),
  }
}
