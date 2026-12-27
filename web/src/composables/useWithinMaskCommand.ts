// composables/useWithinMaskCommand.ts
//
// Single construction path for the Magic Mask apply commands, applied from
// a session (composables/useMagicMask):
//
// - **Copy** (`copyWithinMask`): the flattened cut-out; the cut-out is selected.
// - **Remove** (`removeWithinMask`): the removal patch; the patch is selected.
// - **Isolate** (`isolateWithinMask`): the patch, then the cut-out above it;
//   the cut-out is selected.
//
// The session builds the new sprites; this command places them, bottom to
// top. With a source (the adopted sprite) they are spliced directly above
// it, joining its group; without one (a dragged frame) they land on top of
// the stack. No other sprite is touched.
//
// exec consumes the transient frame sprite first (presence-guarded: after
// undo the frame is deliberately gone and redo must still replay). Undo
// removes the new sprites; the stack reselects the source from the declared
// policy (or empties the selection without one).
//
// The Magic Mask apply path resolves into these commands via
// src/application/commit.ts (the raster-heavy prepared-command entry).

import type { CanvasSprite, SpriteId } from '@/types/canvas'
import {
  createCommandId,
  type CopyWithinMaskCommand,
  type IsolateWithinMaskCommand,
  type RemoveWithinMaskCommand,
} from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

/** Copy: the cut-out above the source (or on top), selected. */
export function createCopyWithinMaskCommand(
  cutout: CanvasSprite,
  frameSpriteId: SpriteId,
  sourceSpriteId: SpriteId | null,
): CopyWithinMaskCommand {
  return withinMaskCommand('copyWithinMask', [cutout], cutout.id, frameSpriteId, sourceSpriteId)
}

/**
 * Remove: the patch above the source (or on top), selected. A patch of a
 * Replace area has no frame, and hides the earlier results of its area
 * (`hiddenSpriteIds`, visible ones only) while it is in the document.
 */
export function createRemoveWithinMaskCommand(
  patch: CanvasSprite,
  frameSpriteId: SpriteId | null,
  sourceSpriteId: SpriteId | null,
  hiddenSpriteIds: SpriteId[] = [],
): RemoveWithinMaskCommand {
  const command = withinMaskCommand(
    'removeWithinMask',
    [patch],
    patch.id,
    frameSpriteId,
    sourceSpriteId,
  )
  const show = (visible: boolean) => {
    for (const id of hiddenSpriteIds) useDocumentStore().setVisible(id, visible)
  }
  return {
    ...command,
    hiddenSpriteIds,
    modifiedSpriteIds: [...hiddenSpriteIds],
    exec(doc) {
      command.exec(doc)
      show(false)
    },
    undo(doc) {
      show(true)
      return command.undo(doc)
    },
  }
}

/** Isolate: source, patch, cut-out from the bottom; the cut-out is selected. */
export function createIsolateWithinMaskCommand(
  patch: CanvasSprite,
  cutout: CanvasSprite,
  frameSpriteId: SpriteId,
  sourceSpriteId: SpriteId | null,
): IsolateWithinMaskCommand {
  return withinMaskCommand(
    'isolateWithinMask',
    [patch, cutout],
    cutout.id,
    frameSpriteId,
    sourceSpriteId,
  )
}

interface WithinMaskCommands {
  copyWithinMask: CopyWithinMaskCommand
  removeWithinMask: Omit<RemoveWithinMaskCommand, 'hiddenSpriteIds'>
  isolateWithinMask: IsolateWithinMaskCommand
}

function withinMaskCommand<K extends keyof WithinMaskCommands>(
  kind: K,
  created: CanvasSprite[],
  selectedId: SpriteId,
  frameSpriteId: SpriteId | null,
  sourceSpriteId: SpriteId | null,
): WithinMaskCommands[K] {
  const sourceId =
    sourceSpriteId && useDocumentStore().sprites.value.some((o) => o.id === sourceSpriteId)
      ? sourceSpriteId
      : null

  const command: WithinMaskCommands[keyof WithinMaskCommands] = {
    id: createCommandId(),
    kind: kind as keyof WithinMaskCommands,
    created,
    sourceSpriteId: sourceId,
    frameSpriteId,
    createdSpriteIds: created.map((sprite) => sprite.id),
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [selectedId] },
    selectionOnUndo: sourceId ? { replace: [sourceId] } : { clear: true },
    exec() {
      const doc = useDocumentStore()
      const list = doc.sprites.value
      // Consume the frame sprite first — presence-guarded so redo replays
      // cleanly after undo (the frame is deliberately not resurrected).
      const frameIndex = list.findIndex((o) => o.id === frameSpriteId)
      if (frameIndex >= 0) list.splice(frameIndex, 1)
      let below = sourceId
      for (const sprite of created) {
        if (below) doc.insertSpriteAbove(below, sprite)
        else doc.addSprite(sprite)
        if (below) below = sprite.id
      }
    },
    undo() {
      const doc = useDocumentStore()
      for (const sprite of [...created].reverse()) doc.removeSprite(sprite.id)
    },
  }
  // The three kinds share one shape; only the kind literal tells them apart.
  return command as WithinMaskCommands[K]
}
