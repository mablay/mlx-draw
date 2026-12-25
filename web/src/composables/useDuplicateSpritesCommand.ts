// composables/useDuplicateSpritesCommand.ts
//
// Single construction path for the `duplicateSprites` command — the `d`
// hotkey (src/hotkeys/registry.ts). Copies keep the source's exact
// transform (in place, not on top of the stack) and are inserted directly
// above their source in z-order; rasters are deep-cloned by canvas/sprite
// `cloneSprite` so a copy never shares pixels with its source.
//
// Pending (in-flight generation) sources are skipped, never duplicated —
// with a toast when some were skipped. Selection is applied by the stack
// from the declared policies: exec selects the copies, undo restores the
// sources. Redo re-runs exec — deterministic because this command never
// removes its sources; a source deleted between duplicate and redo is
// simply skipped at re-exec and its copy is not re-inserted (accepted edge
// case).
//
// The `d` hotkey resolves into the `sprite-duplicate` action
// (src/application/actions.ts), whose handler builds the command here and
// commits it through the application commit path.

import { cloneSprite } from '@/canvas/sprite'
import { type CanvasSprite, type SpriteId } from '@/types/canvas'
import { createCommandId, type DuplicateSpritesCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'
import { useToastStore } from './useToastStore'

export function createDuplicateSpritesCommand(
  ids: readonly SpriteId[],
): DuplicateSpritesCommand | null {
  const wanted = new Set(ids)
  // Resolve against the live list in z-order, dropping pending sources.
  const sources: SpriteId[] = []
  const created: CanvasSprite[] = []
  let skippedPending = false
  for (const sprite of useDocumentStore().sprites.value) {
    if (!wanted.has(sprite.id)) continue
    if (sprite.status.kind === 'pending') {
      skippedPending = true
      continue
    }
    sources.push(sprite.id)
    created.push(cloneSprite(sprite))
  }
  if (skippedPending) useToastStore().push("Pending sprites can't be duplicated", 'info')
  if (sources.length === 0) return null

  const copyIds = created.map((copy) => copy.id)
  return {
    id: createCommandId(),
    kind: 'duplicateSprites',
    sources,
    created,
    createdSpriteIds: copyIds,
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: copyIds },
    selectionOnUndo: { replace: sources },
    exec() {
      const doc = useDocumentStore()
      // insertSpriteAbove does a fresh index lookup per source: earlier
      // copies in this same pass shift later sources right, so
      // multi-duplicate z-order stays correct (source, copy, source, copy
      // …). Copies of grouped sources join the group above their source.
      for (let i = 0; i < sources.length; i++) {
        const sourceId = sources[i]
        const copy = created[i]
        if (!sourceId || !copy) continue
        doc.insertSpriteAbove(sourceId, copy)
      }
    },
    undo() {
      const doc = useDocumentStore()
      for (const copy of created) doc.removeSprite(copy.id)
    },
  }
}
