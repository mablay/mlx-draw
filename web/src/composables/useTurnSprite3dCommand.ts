// composables/useTurnSprite3dCommand.ts
//
// Single construction path for the `turnSprite3d` command — the commit of a
// 3D Turn session (@doc docs/turn-3d.md), reached through the
// `turn-sprite-3d` action. The new sprite is built by the caller from the
// rendered turn; this command inserts it directly above the source (inside
// the source's group when it has one, as Merge does) and removes the source
// in the same step through a nested delete built up front, so one undo
// restores the source's exact object, z-order and group records.
//
// Selection is applied by the stack from the declared policies: exec selects
// only the new sprite, undo selects the source again.

import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { createCommandId, type TurnSprite3dCommand } from '@/types/command'
import { createDeleteSpritesCommand } from './useDeleteSpritesCommand'
import { useDocumentStore } from './useDocumentStore'

export function createTurnSprite3dCommand(
  sourceId: SpriteId,
  turned: CanvasSprite,
): TurnSprite3dCommand | null {
  // Built before the new sprite exists, so its index and group records
  // describe the pre-turn state that undo restores into.
  const removal = createDeleteSpritesCommand([sourceId])
  if (!removal) return null
  return {
    id: createCommandId(),
    kind: 'turnSprite3d',
    source: sourceId,
    turned,
    createdSpriteIds: [turned.id],
    deletedSpriteIds: [sourceId],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [turned.id] },
    selectionOnUndo: { replace: [sourceId] },
    exec(doc) {
      useDocumentStore().insertSpriteAbove(sourceId, turned)
      removal.exec(doc)
    },
    undo(doc) {
      useDocumentStore().removeSprite(turned.id)
      removal.undo(doc)
    },
  }
}
