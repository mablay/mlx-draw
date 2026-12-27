// composables/useDeleteSpritesCommand.ts
//
// Single construction path for every `deleteSprites` command — the
// backspace hotkey and the SpritesPanel delete button both resolve into
// the `sprite-delete` action (src/application/actions.ts), whose handler
// builds the command here and commits it through the application commit
// path, so both are undoable.
//
// The command stores the full deleted CanvasSprites (rasters included)
// plus each one's original list index, so undo splices them back at their
// exact pre-delete z-order — including pending sprites, which can exist in
// the in-memory document even though they never persist. A deleted pending
// sprite's submission effect is detached (cancelled) by exec, and its undo
// restores the sprite idle — never a pending zombie that would resume
// inference.
//
// Selection is applied by the stack from the declared policies: exec
// removes exactly the deleted ids and, when that empties the selection,
// selects the next sprite in the list; undo leaves the selection alone
// (selection is not a command).

import type { CanvasSprite, CanvasSpriteGroup, SpriteId } from '@/types/canvas'
import { createCommandId, type DeleteSpritesCommand, type SelectionPolicy } from '@/types/command'
import { detachGenerationEffect } from '@/application/jobEffects'
import { useDocumentStore } from './useDocumentStore'

/**
 * The selection outcome of deleting `ids`, built before they leave the
 * document. The fallback is the next sprite in Sprites Panel order (top of
 * the stack first): the nearest one below the lowest deleted sprite, else
 * the nearest one above it, else none.
 */
export function selectionAfterDelete(ids: readonly SpriteId[]): SelectionPolicy {
  const gone = new Set(ids)
  const order = useDocumentStore().sprites.value.map((sprite) => sprite.id)
  const lowest = order.findIndex((id) => gone.has(id))
  const fallback = order[lowest - 1] ?? order.find((id) => !gone.has(id)) ?? null
  return { remove: [...ids], fallback }
}

export function createDeleteSpritesCommand(ids: readonly SpriteId[]): DeleteSpritesCommand | null {
  const store = useDocumentStore()
  const wanted = new Set(ids)
  const deleted: CanvasSprite[] = []
  const indices: number[] = []
  // Resolve against the live list in z-order so indices are the sprites'
  // real positions in the array that IS the z-order (per types/canvas.ts).
  store.sprites.value.forEach((sprite, index) => {
    if (!wanted.has(sprite.id)) return
    deleted.push(sprite)
    indices.push(index)
  })
  if (deleted.length === 0) return null

  // Groups touched by the deletion — exec removes each id from membership
  // (an emptied record disappears), so undo must restore those records.
  const groupsBefore: CanvasSpriteGroup[] = store.groups.value
    .filter((group) => group.spriteIds.some((id) => wanted.has(id)))
    .map((group) => ({ ...group, spriteIds: [...group.spriteIds] }))

  return {
    id: createCommandId(),
    kind: 'deleteSprites',
    deleted,
    indices,
    deletedSpriteIds: [...ids],
    createdSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: selectionAfterDelete(ids),
    exec() {
      const doc = useDocumentStore()
      for (const id of ids) {
        doc.removeSprite(id)
      }
      // A deleted pending sprite's live submission effect must never keep
      // writing (or resurrect the job): detach it with transport
      // cancellation — its late terminal events stay inert.
      for (const sprite of deleted) {
        if (sprite.status.kind === 'pending') detachGenerationEffect(sprite.id)
      }
    },
    undo() {
      const doc = useDocumentStore()
      const list = doc.sprites.value
      // Ascending index order: every remaining stored index sits right of
      // the ones already re-inserted, so splicing at the stored slot is
      // exact without offset arithmetic. splice clamps an out-of-range
      // index to the list end (other commands may have shrunk the list).
      for (let i = 0; i < deleted.length; i++) {
        const sprite = deleted[i]
        const index = indices[i]
        if (!sprite || index === undefined) continue
        list.splice(index, 0, sprite)
      }
      for (const record of groupsBefore) doc.restoreGroupRecord(record)
      // A pending sprite deleted while its job ran is restored idle with
      // its latest captured raster — never a pending zombie. Idle sprites
      // pass through untouched (setStatusIdle only flips pending → idle).
      for (const sprite of deleted) doc.setStatusIdle(sprite.id)
    },
  }
}
