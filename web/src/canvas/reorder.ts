// canvas/reorder.ts
//
// Block-aware reorder primitives on a plain array, generic over the item
// type with an id accessor. Shared by the document store's direct state ops
// (`reorder`, `reorderGroup`) and the `reorderSprites` command's planner, so
// the two can never disagree about how a slot move or a whole-block move
// behaves. Both primitives keep the array order IS the z-order contract
// (per types/canvas.ts) and never split a group's contiguous block.

import type { SpriteId } from '@/types/canvas'

/**
 * Move one item from `fromIndex` to `toIndex` in place. Out-of-range
 * indices are a silent no-op (the store op's established behavior — a
 * nudge clamped at a list edge does nothing).
 */
export function spliceReorder<T>(list: T[], fromIndex: number, toIndex: number): void {
  if (fromIndex < 0 || fromIndex >= list.length) return
  if (toIndex < 0 || toIndex >= list.length) return
  const [moved] = list.splice(fromIndex, 1)
  if (moved) list.splice(toIndex, 0, moved)
}

/**
 * Move a contiguous block (its member ids in membership order) so the
 * block's TOP member (its last membership entry) lands at `targetIndex` —
 * an index in the pre-move array, the same "the dragged item takes the
 * target row's z slot" convention the panel uses. No-op when the target
 * sits inside the block itself. An insertion point strictly inside another
 * block would split it — snap to the edge of the containing block nearest
 * the original drop position (`targetAdj`), so blocks stay whole: dropping
 * on a block's lower member lands below it, on its upper member above it.
 *
 * `otherMemberIds` lists the member ids of every other block (they are
 * never split; their ranges are located by their first member's id).
 */
export function reorderGroupBlock<T>(
  list: T[],
  idOf: (item: T) => SpriteId,
  memberIds: readonly SpriteId[],
  targetIndex: number,
  otherMemberIds: readonly (readonly SpriteId[])[],
): void {
  const head = memberIds[0]
  if (head === undefined) return
  const start = list.findIndex((item) => idOf(item) === head)
  if (start < 0) return
  const length = memberIds.length
  if (targetIndex > start && targetIndex < start + length) return
  const block = list.splice(start, length)
  // Top lands at the target: block start = targetIndex − length + 1 when
  // the target sits below the block, or exactly targetIndex when it sits
  // above (the block then occupies the target's slot and what followed).
  // targetAdj is the target slot's position after our block was removed.
  const targetAdj = targetIndex < start ? targetIndex : targetIndex - length
  let insertAt = Math.min(Math.max(targetAdj + 1, 0), list.length)
  for (const other of otherMemberIds) {
    const otherHead = other[0]
    if (otherHead === undefined) continue
    const otherStart = list.findIndex((item) => idOf(item) === otherHead)
    if (otherStart < 0) continue
    const otherEnd = otherStart + other.length // exclusive
    if (insertAt > otherStart && insertAt < otherEnd) {
      insertAt = targetAdj - otherStart < otherEnd - targetAdj ? otherStart : otherEnd
    }
  }
  list.splice(insertAt, 0, ...block)
}
