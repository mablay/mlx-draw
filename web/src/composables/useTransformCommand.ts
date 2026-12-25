// composables/useTransformCommand.ts
//
// Single construction path for every `transformSprites` command — the move
// drag (select tool's sprite-click session) and the Transformer's
// scale/rotate gestures (OverlayLayer's transformstart/transformend) both
// resolve into the `sprite-transform` action, whose handler builds the
// command here and commits it through the application commit path.
//
// One gesture, one command, committed only at gesture end — never
// mid-transformation. Snapshot arrays are copied into immutable locals at
// build time: the command's undo must not alias any gesture-scoped buffer
// that the caller clears afterwards, otherwise undo later applies an
// emptied list and silently does nothing.
//
// Selection is untouched (no declared policy: preserve on exec and undo).

import type { Transform } from '@/types/canvas'
import { createCommandId, type TransformSpritesCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'
import { type TransformSnapshot } from '@/canvas/geometry'

function transformsEqual(a: Transform, b: Transform): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.scaleX === b.scaleX &&
    a.scaleY === b.scaleY &&
    a.rotation === b.rotation
  )
}

/**
 * Build one `transformSprites` command from per-sprite gesture-start →
 * gesture-end snapshots, or null when nothing changed. Callers own gesture
 * bookkeeping (capturing `before` at gesture start, `after` at gesture
 * end) — this only handles the command itself.
 */
export function createTransformSpritesCommand(
  snapshots: readonly TransformSnapshot[],
): TransformSpritesCommand | null {
  const changed = snapshots.filter((s) => !transformsEqual(s.before, s.after))
  if (changed.length === 0) return null

  const ids = changed.map((s) => s.spriteId)
  const beforeList = changed.map((s) => ({ ...s.before }))
  const afterList = changed.map((s) => ({ ...s.after }))

  return {
    id: createCommandId(),
    kind: 'transformSprites',
    spriteIds: ids,
    transformBefore: beforeList,
    transformAfter: afterList,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec: () => {
      useDocumentStore().applyTransforms(
        afterList.map((t, i) => ({ spriteId: ids[i]!, transform: t })),
      )
    },
    undo: () => {
      useDocumentStore().applyTransforms(
        beforeList.map((t, i) => ({ spriteId: ids[i]!, transform: t })),
      )
    },
  }
}
