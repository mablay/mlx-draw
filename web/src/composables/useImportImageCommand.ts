// composables/useImportImageCommand.ts
//
// Single construction path for the `importImage` command — the dropped
// image import (composables/useImageDrop). The caller decodes the file and
// assembles the sprite (raster at the sprite size, drop placement
// transform); exec inserts it on top of the stack, undo removes it.
//
// Selection is applied by the stack from the declared policy: exec selects
// the imported sprite so the Transformer picks it up immediately (see
// OverlayLayer's watcher); undo preserves whatever the user selected
// meanwhile.

import type { CanvasSprite } from '@/types/canvas'
import { createCommandId, type ImportImageCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createImportImageCommand(sprite: CanvasSprite): ImportImageCommand {
  return {
    id: createCommandId(),
    kind: 'importImage',
    sprite,
    createdSpriteIds: [sprite.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [sprite.id] },
    exec: () => useDocumentStore().addSprite(sprite),
    undo: () => useDocumentStore().removeSprite(sprite.id),
  }
}
