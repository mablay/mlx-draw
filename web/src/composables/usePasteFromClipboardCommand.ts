// composables/usePasteFromClipboardCommand.ts
//
// Single construction path for the `pasteFromClipboard` command — sprites
// restored from the clipboard cache (src/application/clipboard.ts,
// @doc docs/frontend/clipboard.md#pasting). The caller hands over the
// decoded sprites with fresh ids; exec puts them on top of the stack in
// their copied z-order, undo removes them. Selection is applied by the
// stack from the declared policies: exec selects the pasted sprites, undo
// restores the selection from before the paste.

import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { createCommandId, type PasteFromClipboardCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createPasteFromClipboardCommand(
  pasted: CanvasSprite[],
  selectionBefore: readonly SpriteId[],
): PasteFromClipboardCommand | null {
  if (pasted.length === 0) return null
  const ids = pasted.map((sprite) => sprite.id)
  return {
    id: createCommandId(),
    kind: 'pasteFromClipboard',
    pasted,
    createdSpriteIds: ids,
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: ids },
    selectionOnUndo: { replace: [...selectionBefore] },
    exec() {
      const doc = useDocumentStore()
      for (const sprite of pasted) doc.addSprite(sprite)
    },
    undo() {
      const doc = useDocumentStore()
      for (const sprite of pasted) doc.removeSprite(sprite.id)
    },
  }
}
