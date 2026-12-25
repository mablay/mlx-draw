// composables/useLiquifyCommand.ts
//
// Single construction path for the two Liquify commits (@doc docs/liquify.md),
// reached through the `liquify` action:
//  - `liquifySprite` swaps a sprite's content and mask for their warped
//    versions in place, through the document store's write funnel, so the
//    composite is recomposited exactly as after a brush stroke;
//  - `liquifyRect` puts the warped flattened picture of a dragged rect on
//    top of the stack as a new sprite, consuming the transient frame.
//
// Before-snapshots are detached clones taken at build time, so undo and redo
// replay byte-exact states even after unrelated edits.

import { cloneRasterSurface } from '@/canvas/raster'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'
import {
  createCommandId,
  type LiquifyRectCommand,
  type LiquifySpriteCommand,
} from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createLiquifySpriteCommand(
  id: SpriteId,
  contentAfter: RasterSurface,
  maskAfter: RasterSurface,
): LiquifySpriteCommand | null {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === id)
  if (!sprite || sprite.status.kind !== 'idle') return null
  const contentBefore = cloneRasterSurface(sprite.content)
  const maskBefore = cloneRasterSurface(sprite.mask)
  return {
    id: createCommandId(),
    kind: 'liquifySprite',
    spriteId: id,
    contentBefore,
    maskBefore,
    contentAfter,
    maskAfter,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [id],
    exec() {
      const doc = useDocumentStore()
      doc.setSpriteContent(id, contentAfter)
      doc.setSpriteMask(id, maskAfter)
    },
    undo() {
      const doc = useDocumentStore()
      doc.setSpriteContent(id, contentBefore)
      doc.setSpriteMask(id, maskBefore)
    },
  }
}

export function createLiquifyRectCommand(
  created: CanvasSprite,
  frameSpriteId: SpriteId,
): LiquifyRectCommand {
  return {
    id: createCommandId(),
    kind: 'liquifyRect',
    created,
    frameSpriteId,
    createdSpriteIds: [created.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [created.id] },
    selectionOnUndo: { clear: true },
    exec() {
      const doc = useDocumentStore()
      const list = doc.sprites.value
      const frameIndex = list.findIndex((o) => o.id === frameSpriteId)
      if (frameIndex >= 0) list.splice(frameIndex, 1)
      doc.addSprite(created)
    },
    undo() {
      useDocumentStore().removeSprite(created.id)
    },
  }
}
