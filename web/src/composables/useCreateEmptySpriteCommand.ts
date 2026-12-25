// composables/useCreateEmptySpriteCommand.ts
//
// Single construction path for the `createEmptySprite` command. Two
// placements share it:
//
// - the empty-sprite tool's drag commit (src/tools/empty-sprite-tool.ts):
//   the caller builds the blank sprite at the bbox; exec puts it on top of
//   the stack, and undo keeps whatever the user selected in the meantime.
// - the empty sprite over an existing sprite (the ⇧D hotkey): exec inserts
//   it directly above that sprite, inside its group, and undo puts the
//   selection back on that sprite, the way duplicate does.
//
// Provenance is null and the sprite is idle immediately — no generation
// job. Selection is applied by the stack from the declared policies: exec
// selects the new sprite.

import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { createCommandId, type CreateEmptySpriteCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createEmptySpriteCommand(
  sprite: CanvasSprite,
  aboveSpriteId: SpriteId | null = null,
): CreateEmptySpriteCommand {
  return {
    id: createCommandId(),
    kind: 'createEmptySprite',
    sprite,
    aboveSpriteId,
    createdSpriteIds: [sprite.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [sprite.id] },
    ...(aboveSpriteId ? { selectionOnUndo: { replace: [aboveSpriteId] } } : {}),
    exec: () => {
      const doc = useDocumentStore()
      if (aboveSpriteId) doc.insertSpriteAbove(aboveSpriteId, sprite)
      else doc.addSprite(sprite)
    },
    undo: () => useDocumentStore().removeSprite(sprite.id),
  }
}
