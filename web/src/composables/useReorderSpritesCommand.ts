// composables/useReorderSpritesCommand.ts
//
// Single construction path for `reorderSprites` commands — the block-aware
// z-order permutations (one nudge of any selection shape, one within-block
// drop). The planner reproduces the hotkey nudge behavior against a draft
// order so one nudge press is exactly one command; the slot-move helper
// reproduces the panel drop's splice semantics against the live order. The
// generic factory turns any draft order into the command with
// membership-only group snapshots (a within-block move reorders members
// inside the block, so the group's `spriteIds` follows the array order —
// see ReorderSpritesCommand).
//
// Callers resolve into the `zorder-nudge` / `zorder-move-sprite` actions
// (src/application/actions.ts), whose handlers commit through the
// application commit path. The factory builds the command without
// touching the stack and returns null for a no-op permutation (a nudge
// clamped at an edge, a drop onto the sprite's own row — no history
// entry). Selection is preserved (policy omitted).

import type { GroupId, SpriteId } from '@/types/canvas'
import { createCommandId, type ReorderSpritesCommand } from '@/types/command'
import { reorderGroupBlock, spliceReorder } from '@/canvas/reorder'
import { commitPreparedCommand } from '@/application/commit'
import { useDocumentStore } from './useDocumentStore'
import { useSessionState } from './useSessionState'

/**
 * Build one `reorderSprites` command that permutes the live z-order into
 * `orderAfter`, or null when that is the current order (no-op). Affected
 * groups are the ones whose membership (array-order-derived) differs
 * between the two orders; only their membership-only snapshots are
 * carried, never whole records.
 */
export function createReorderSpritesCommand(
  orderAfter: readonly SpriteId[],
): ReorderSpritesCommand | null {
  const store = useDocumentStore()
  const orderBefore = store.sprites.value.map((sprite) => sprite.id)
  const after = [...orderAfter]
  // `orderAfter` must be a full permutation of the live z-order — the
  // command snapshots full orders, not partial moves. Anything else builds
  // nothing rather than silently deriving a wrong membership.
  const isPermutation =
    orderBefore.length === after.length &&
    new Set(after).size === after.length &&
    orderBefore.every((id) => {
      return after.includes(id)
    })
  if (!isPermutation) return null
  const sameOrder = orderBefore.every((id, index) => id === after[index])
  if (sameOrder) return null

  const affected: { groupId: GroupId; before: SpriteId[]; after: SpriteId[] }[] = []
  for (const group of store.groups.value) {
    const members = new Set(group.spriteIds)
    const before = [...group.spriteIds]
    const afterMembers = after.filter((id) => members.has(id))
    const unchanged =
      afterMembers.length === before.length &&
      afterMembers.every((id, index) => id === before[index])
    if (!unchanged) affected.push({ groupId: group.id, before, after: afterMembers })
  }

  return {
    id: createCommandId(),
    kind: 'reorderSprites',
    orderBefore,
    orderAfter: after,
    groupsBefore: affected.map((entry) => ({ groupId: entry.groupId, spriteIds: entry.before })),
    groupsAfter: affected.map((entry) => ({ groupId: entry.groupId, spriteIds: entry.after })),
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    exec() {
      const doc = useDocumentStore()
      doc.applySpriteOrder(after)
      for (const entry of affected) doc.setGroupMembership(entry.groupId, entry.after)
    },
    undo() {
      const doc = useDocumentStore()
      doc.applySpriteOrder(orderBefore)
      for (const entry of affected) doc.setGroupMembership(entry.groupId, entry.before)
    },
  }
}

/**
 * The block-aware nudge planner: reproduces the hotkey nudge behavior
 * against a draft copy of the z-order and returns that draft (equal to the
 * current order when the nudge is fully clamped). Per id, in array order
 * for backward and reverse for forward (so each swap only touches the
 * moved sprite's own slot and captured indices stay valid):
 *
 * - a loose sprite swaps one slot (a nudge off either list edge no-ops);
 * - a member clamps at its block's edge (never crosses the boundary);
 * - a selection covering a whole group moves the block as one unit —
 *   the block's TOP member takes the target slot (the shared
 *   `reorderGroupBlock` primitive, identical to the store's reorderGroup).
 */
function planNudgedOrder(step: -1 | 1): SpriteId[] {
  const doc = useDocumentStore()
  const session = useSessionState()
  const draft = doc.sprites.value.map((sprite) => sprite.id)
  const selected = new Set(session.selectedSpriteIds.value)
  const selectedIds = doc.sprites.value
    .filter((sprite) => selected.has(sprite.id))
    .map((sprite) => sprite.id)
  const ids = step === -1 ? selectedIds : [...selectedIds].reverse()
  for (const id of ids) {
    const index = draft.indexOf(id)
    if (index < 0) continue
    const group = doc.findGroupOf(id)
    if (!group) {
      spliceReorder(draft, index, index + step)
      continue
    }
    const blockStart = draft.indexOf(group.spriteIds[0]!)
    if (blockStart < 0) continue
    const coversWholeBlock = group.spriteIds.every((memberId) => selected.has(memberId))
    if (coversWholeBlock) {
      const blockEnd = blockStart + group.spriteIds.length // exclusive
      const others = doc.groups.value
        .filter((other) => other.id !== group.id)
        .map((other) => other.spriteIds)
      reorderGroupBlock(
        draft,
        (entry) => entry,
        group.spriteIds,
        step === -1 ? blockStart - 1 : blockEnd,
        others,
      )
      continue
    }
    const edge = step === -1 ? blockStart : blockStart + group.spriteIds.length - 1
    if (index === edge) continue // clamped at the block boundary
    spliceReorder(draft, index, index + step)
  }
  return draft
}

/**
 * One nudge press → at most one `reorderSprites` command: plan the draft
 * order, then commit the permutation. Clamped/no-op nudges commit nothing.
 * Returns the built command (whose `orderBefore`/`orderAfter` carry the
 * affected ids for truthful action results), or null when nothing was
 * committed.
 */
export function nudgeSelectedZOrder(step: -1 | 1): ReorderSpritesCommand | null {
  const command = createReorderSpritesCommand(planNudgedOrder(step))
  if (command) commitPreparedCommand(command)
  return command
}

/**
 * One within-block panel drop → at most one `reorderSprites` command: the
 * dragged sprite takes the target row's z slot via the same splice
 * semantics the store's slot move used (`spliceReorder`), and the
 * permutation is committed as a command. Returns the built command (or
 * null when the sprite doesn't resolve or the target slot is its own).
 */
export function moveSpriteToSlot(
  spriteId: SpriteId,
  targetIndex: number,
): ReorderSpritesCommand | null {
  const doc = useDocumentStore()
  const order = doc.sprites.value.map((sprite) => sprite.id)
  const fromIndex = order.indexOf(spriteId)
  if (fromIndex < 0) return null
  spliceReorder(order, fromIndex, targetIndex)
  const command = createReorderSpritesCommand(order)
  if (command) commitPreparedCommand(command)
  return command
}
