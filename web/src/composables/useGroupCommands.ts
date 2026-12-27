// composables/useGroupCommands.ts
//
// Single construction path for the group commands — the ⌘G / ⌘⇧G hotkeys
// and the Sprites Panel's header actions and drag-drop all resolve into
// `group-create` / `group-delete` / `group-move-sprites` /
// `group-reorder-block` actions (src/application/actions.ts), whose
// handlers build the commands here and commit them through the
// application commit path, so every structural group change is undoable.
// Group visibility (its own appearance command) and group rename (a plain
// state op, parity with `rename`) never arrive here.
//
// Each `create*` constructor builds its command against the live document
// at build time (snapshots are detached copies; exec/undo capture inline,
// forward ops re-runnable so redo replays deterministically). Selection
// is applied by the stack from the declared policies: only the two delete
// commands remove their ids from the selection; every other group command
// preserves it.

import type { CanvasSprite, CanvasSpriteGroup, GroupId, SpriteId } from '@/types/canvas'
import {
  createCommandId,
  type CreateGroupCommand,
  type DeleteGroupCommand,
  type MoveSpritesBetweenGroupsCommand,
  type ReorderGroupCommand,
} from '@/types/command'
import { detachGenerationEffect } from '@/application/jobEffects'
import { selectionAfterDelete } from './useDeleteSpritesCommand'
import { useDocumentStore } from './useDocumentStore'

function snapshotGroup(group: CanvasSpriteGroup): CanvasSpriteGroup {
  return {
    id: group.id,
    name: group.name,
    spriteIds: [...group.spriteIds],
    visible: group.visible,
    collapsed: group.collapsed,
  }
}

function spriteOrder(): SpriteId[] {
  return useDocumentStore().sprites.value.map((sprite) => sprite.id)
}

/**
 * Group the given sprites into one contiguous block. The selection keeps
 * exactly its member sprites (no selection change is needed), so exec only
 * reorders the array and registers the record.
 */
export function createCreateGroupCommand(
  spriteIds: readonly SpriteId[],
  name?: string,
): CreateGroupCommand | null {
  const store = useDocumentStore()
  const ids = [...spriteIds]
  if (ids.length === 0) return null
  const orderBefore = spriteOrder()
  // Members leave any groups they already belong to (an emptied record
  // disappears), so undo must restore those records too.
  const affected = new Set<SpriteId | GroupId>(ids)
  const groupsBefore = store.groups.value
    .filter((group) => group.spriteIds.some((id) => affected.has(id)))
    .map(snapshotGroup)
  let created: CanvasSpriteGroup | null = null

  return {
    id: createCommandId(),
    kind: 'createGroup',
    spriteIds: ids,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids.filter((id) => store.sprites.value.some((o) => o.id === id)),
    exec() {
      if (created) {
        store.createGroups(ids, undefined, created)
      } else {
        const groupId = store.createGroups(ids, name)
        const record = store.groups.value.find((group) => group.id === groupId)
        created = record ? snapshotGroup(record) : null
      }
    },
    undo() {
      if (created) store.dissolveGroup(created.id)
      store.applySpriteOrder(orderBefore)
      for (const record of groupsBefore) store.restoreGroupRecord(record)
    },
  }
}

/**
 * Delete one group and all its member sprites, undoably. Undo restores the
 * sprites at their exact pre-delete indices AND the group record — the
 * mirror image of `deleteSprites` plus membership. Exec removes the member
 * ids from the selection and moves on to the next sprite when that empties
 * it (declared policy).
 */
export function createDeleteGroupCommand(groupId: GroupId): DeleteGroupCommand | null {
  const store = useDocumentStore()
  const record = store.groups.value.find((group) => group.id === groupId)
  if (!record) return null
  const group = snapshotGroup(record)

  const deleted: CanvasSprite[] = []
  const indices: number[] = []
  store.sprites.value.forEach((sprite, index) => {
    if (!group.spriteIds.includes(sprite.id)) return
    deleted.push(sprite)
    indices.push(index)
  })

  return {
    id: createCommandId(),
    kind: 'deleteGroup',
    group,
    deleted,
    indices,
    createdSpriteIds: [],
    deletedSpriteIds: [...group.spriteIds],
    modifiedSpriteIds: [],
    selectionOnExec: selectionAfterDelete(group.spriteIds),
    exec() {
      const doc = useDocumentStore()
      for (const id of group.spriteIds) {
        // removeSprite drops the id from membership; the last member also
        // dissolves the record — both effects are what exec wants.
        doc.removeSprite(id)
      }
      // Pending members' live submission effects are detached (cancelled) —
      // their late terminal events must not write to sprites that left the
      // document; undo restores such members idle, never pending.
      for (const sprite of deleted) {
        if (sprite.status.kind === 'pending') detachGenerationEffect(sprite.id)
      }
    },
    undo() {
      const list = store.sprites.value
      for (let i = 0; i < deleted.length; i++) {
        const sprite = deleted[i]
        const index = indices[i]
        if (!sprite || index === undefined) continue
        list.splice(index, 0, sprite)
      }
      store.restoreGroupRecord(group)
      // Deleted-while-pending members come back idle (see deleteSprites).
      for (const sprite of deleted) store.setStatusIdle(sprite.id)
    },
  }
}

/**
 * Move sprites into a target group's block (targetGroupId set, insertion at
 * `targetIndex` in the pre-move array), or out of every group when the
 * target is null (ungroup — members become loose where they are). Undo
 * restores the full pre-move z-order plus every affected group's record.
 */
export function createMoveSpritesBetweenGroupsCommand(
  spriteIds: readonly SpriteId[],
  targetGroupId: GroupId | null,
  targetIndex?: number,
): MoveSpritesBetweenGroupsCommand | null {
  const store = useDocumentStore()
  const ids = [...spriteIds]
  if (ids.length === 0) return null

  const orderBefore = spriteOrder()
  const affected = new Set<SpriteId | GroupId>(ids)
  // Affected = the target group plus every group containing a moved sprite.
  const groupsBefore = store.groups.value
    .filter((group) => group.id === targetGroupId || group.spriteIds.some((id) => affected.has(id)))
    .map(snapshotGroup)
  if (targetGroupId && !groupsBefore.some((group) => group.id === targetGroupId)) return null

  return {
    id: createCommandId(),
    kind: 'moveSpritesBetweenGroups',
    spriteIds: ids,
    targetGroupId,
    targetIndex: targetIndex ?? null,
    groupsBefore,
    orderBefore,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec() {
      if (targetGroupId && targetIndex !== undefined) {
        store.moveSpritesToGroup(ids, targetGroupId, targetIndex)
      } else {
        // Ungroup: members become loose; a member strictly between two
        // remaining ones is relocated to the nearer block edge so the block
        // stays contiguous (store-level rule, see ungroupSprites).
        store.ungroupSprites(ids)
      }
    },
    undo() {
      store.applySpriteOrder(orderBefore)
      for (const record of groupsBefore) store.restoreGroupRecord(record)
    },
  }
}

/**
 * Move a group's whole contiguous block as a unit (drag the group header).
 * Undo restores the full pre-move z-order; blocks stay contiguous in both
 * directions and other groups are never split.
 */
export function createReorderGroupCommand(
  groupId: GroupId,
  targetIndex: number,
): ReorderGroupCommand {
  const store = useDocumentStore()
  const orderBefore = spriteOrder()

  return {
    id: createCommandId(),
    kind: 'reorderGroup',
    groupId,
    targetIndex,
    orderBefore,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    exec() {
      store.reorderGroup(groupId, targetIndex)
    },
    undo() {
      store.applySpriteOrder(orderBefore)
    },
  }
}
