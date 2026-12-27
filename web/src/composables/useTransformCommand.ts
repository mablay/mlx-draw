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
// A sprite whose own top edge is no longer the topmost one after the gesture
// has its rasters turned by quarter turns, with the transform rewritten so the
// picture stays the same (@doc docs/frontend/canvas-operations.md#geometry-and-spaces). The turn
// moves pixels without loss, so undo turns the current rasters back instead
// of keeping copies.
//
// Selection is untouched (no declared policy: preserve on exec and undo).

import type { SpriteId, Transform } from '@/types/canvas'
import { createCommandId, type TransformSpritesCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'
import { type TransformSnapshot } from '@/canvas/geometry'
import {
  inverseTurns,
  turnMargins,
  uprightPlacement,
  withTopEdgeRotation,
  type QuarterTurns,
} from '@/canvas/orientation'
import { useExpandFrame } from './useExpandFrame'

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
 * The placement a gesture's end transform commits as. Only a settled sprite
 * of plain pixels can be turned: a text box is drawn anew from its text, and
 * a pending sprite's frames still arrive in the orientation it was sent in.
 */
function committedPlacement(snapshot: TransformSnapshot): {
  transform: Transform
  turns: QuarterTurns
} {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === snapshot.spriteId)
  if (!sprite || sprite.text !== null || sprite.status.kind !== 'idle') {
    return { transform: withTopEdgeRotation(snapshot.after), turns: 0 }
  }
  return uprightPlacement(snapshot.after, sprite.content.width, sprite.content.height)
}

/** Turns a sprite's rasters, and its Expand frame along with them. */
function turnSprite(id: SpriteId, turns: QuarterTurns): void {
  if (turns === 0) return
  useDocumentStore().turnSpriteRasters(id, turns)
  const frame = useExpandFrame()
  if (frame.frame.value?.spriteId === id) {
    frame.setExtension(id, turnMargins(frame.extensionFor(id), turns))
  }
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
  const placements = changed.map(committedPlacement)
  const afterList = placements.map((p) => p.transform)
  const turnsList = placements.map((p) => p.turns)

  return {
    id: createCommandId(),
    kind: 'transformSprites',
    spriteIds: ids,
    transformBefore: beforeList,
    transformAfter: afterList,
    quarterTurns: turnsList,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec: () => {
      ids.forEach((id, i) => turnSprite(id, turnsList[i]!))
      useDocumentStore().applyTransforms(
        afterList.map((t, i) => ({ spriteId: ids[i]!, transform: t })),
      )
    },
    undo: () => {
      ids.forEach((id, i) => turnSprite(id, inverseTurns(turnsList[i]!)))
      useDocumentStore().applyTransforms(
        beforeList.map((t, i) => ({ spriteId: ids[i]!, transform: t })),
      )
    },
  }
}
