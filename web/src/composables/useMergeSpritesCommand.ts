// composables/useMergeSpritesCommand.ts
//
// Single construction path for the `mergeSprites` command — the ⌘E hotkey
// (sources deleted) and ⌘⇧E (sources kept), both resolving into the
// `sprite-merge` action (src/application/actions.ts).
//
// The merge set is the named sprites that are scene sources (visible,
// non-pending). Fewer than two of them builds nothing. The new sprite
// covers the smallest world rect containing the full rasters of the merge
// set and is rasterized at the size contract's ~1MP resolution, drawing
// only the merged sprites (neighbors are not baked in) at their effective
// opacities. It lands directly above the topmost merged sprite — inside
// that sprite's group when it has one — and the sources are then deleted
// by a nested delete command built up front, so undo restores their exact
// z-order and group records.
//
// Selection is applied by the stack from the declared policies: exec
// selects only the merged sprite, undo selects the sources again.

import { selectedSpriteBounds } from '@/canvas/bounds'
import { renderSelectionMerge } from '@/canvas/render'
import { buildMergedSprite } from '@/canvas/sprite'
import { type SpriteId } from '@/types/canvas'
import { createCommandId, type MergeSpritesCommand } from '@/types/command'
import { isSceneSource } from '@/canvas/document'
import { createDeleteSpritesCommand } from './useDeleteSpritesCommand'
import { useDocumentStore } from './useDocumentStore'

/** The named ids that take part in a merge, in z-order. */
export function mergeableSpriteIds(ids: readonly SpriteId[]): SpriteId[] {
  const wanted = new Set(ids)
  const doc = useDocumentStore().document.value
  return doc.sprites
    .filter((sprite) => wanted.has(sprite.id) && isSceneSource(doc, sprite))
    .map((sprite) => sprite.id)
}

export function createMergeSpritesCommand(
  ids: readonly SpriteId[],
  keepSources: boolean,
): MergeSpritesCommand | null {
  const sources = mergeableSpriteIds(ids)
  const topmost = sources[sources.length - 1]
  if (sources.length < 2 || !topmost) return null

  const store = useDocumentStore()
  const sourceSet = new Set(sources)
  const rect = selectedSpriteBounds(store.document.value, sourceSet)
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null

  const merged = buildMergedSprite(
    rect,
    renderSelectionMerge(store.document.value, sourceSet, rect),
  )
  // Built before the merged sprite exists, so its indices describe the
  // pre-merge list that undo restores into.
  const removal = keepSources ? null : createDeleteSpritesCommand(sources)

  return {
    id: createCommandId(),
    kind: 'mergeSprites',
    merged,
    sources,
    keepSources,
    createdSpriteIds: [merged.id],
    deletedSpriteIds: keepSources ? [] : [...sources],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [merged.id] },
    selectionOnUndo: { replace: sources },
    exec(doc) {
      useDocumentStore().insertSpriteAbove(topmost, merged)
      removal?.exec(doc)
    },
    undo(doc) {
      useDocumentStore().removeSprite(merged.id)
      removal?.undo(doc)
    },
  }
}
