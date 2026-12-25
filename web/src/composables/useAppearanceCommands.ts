// composables/useAppearanceCommands.ts
//
// Single construction path for the ordinary per-appearance edits — sprite
// opacity, sprite effects, sprite visibility, group visibility. Each
// `create*` factory builds its command; values are clamped here (the
// shared clamp transitions, `clampOpacity` and `clampEffect`) and no-op
// edits build nothing (a factory returning null means no history entry).
// The opacity and effect factories take the pre-transition value as
// `before` so a slider draft session that previewed into the live document
// commits its captured draft value rather than the already-previewed store
// state.
//
// Selection is applied by the stack from the declared policies; every
// command here preserves the selection (policy omitted).

import type { GroupId, SpriteEffectKey, SpriteId } from '@/types/canvas'
import {
  createCommandId,
  type SetGroupVisibilityCommand,
  type SetSpriteEffectCommand,
  type SetSpriteOpacityCommand,
  type ToggleSpriteVisibilityCommand,
} from '@/types/command'
import { useDocumentStore } from './useDocumentStore'
import { clampOpacity } from '@/lib/clamp'
import { clampEffect } from '@/canvas/effects'

/** One sprite's scalar transition: the pre-transition value plus the target. */
export interface SpriteScalarUpdate {
  spriteId: SpriteId
  before: number
  after: number
}

/**
 * Build one `setSpriteOpacity` command from per-sprite transitions, or
 * null when every update is a no-op (equal before/after, or an id that no
 * longer resolves). Unknown ids are skipped; known ids with an unchanged
 * clamped value are skipped.
 */
export function createSetSpriteOpacityCommand(
  updates: readonly SpriteScalarUpdate[],
): SetSpriteOpacityCommand | null {
  const store = useDocumentStore()
  const ids: SpriteId[] = []
  const beforeList: number[] = []
  const afterList: number[] = []
  for (const update of updates) {
    const sprite = store.sprites.value.find((o) => o.id === update.spriteId)
    if (!sprite) continue
    const after = clampOpacity(update.after)
    if (update.before === after) continue
    ids.push(update.spriteId)
    beforeList.push(update.before)
    afterList.push(after)
  }
  if (ids.length === 0) return null

  return {
    id: createCommandId(),
    kind: 'setSpriteOpacity',
    spriteIds: ids,
    opacityBefore: beforeList,
    opacityAfter: afterList,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setOpacity(id, afterList[index]!))
    },
    undo() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setOpacity(id, beforeList[index]!))
    },
  }
}

/**
 * Build one `toggleSpriteVisibility` command setting every given sprite to
 * the uniform target state, or null when no given id resolves or every
 * resolved sprite is already at the target (a press that changes nothing).
 */
export function createToggleSpriteVisibilityCommand(
  spriteIds: readonly SpriteId[],
  visible: boolean,
): ToggleSpriteVisibilityCommand | null {
  const store = useDocumentStore()
  const ids: SpriteId[] = []
  const beforeList: boolean[] = []
  for (const id of spriteIds) {
    const sprite = store.sprites.value.find((o) => o.id === id)
    if (!sprite || sprite.visible === visible) continue
    ids.push(id)
    beforeList.push(sprite.visible)
  }
  if (ids.length === 0) return null
  const afterList = ids.map(() => visible)

  return {
    id: createCommandId(),
    kind: 'toggleSpriteVisibility',
    spriteIds: ids,
    visibilityBefore: beforeList,
    visibilityAfter: afterList,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setVisible(id, afterList[index]!))
    },
    undo() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setVisible(id, beforeList[index]!))
    },
  }
}

/**
 * Build one `setSpriteEffect` command for one effect key from per-sprite
 * transitions, or null when every update is a no-op (equal before/after
 * after clamping, or an id that no longer resolves).
 */
export function createSetSpriteEffectCommand(
  effect: SpriteEffectKey,
  updates: readonly SpriteScalarUpdate[],
): SetSpriteEffectCommand | null {
  const store = useDocumentStore()
  const ids: SpriteId[] = []
  const beforeList: number[] = []
  const afterList: number[] = []
  for (const update of updates) {
    const sprite = store.sprites.value.find((o) => o.id === update.spriteId)
    if (!sprite) continue
    const after = clampEffect(effect, update.after)
    if (update.before === after) continue
    ids.push(update.spriteId)
    beforeList.push(update.before)
    afterList.push(after)
  }
  if (ids.length === 0) return null

  return {
    id: createCommandId(),
    kind: 'setSpriteEffect',
    spriteIds: ids,
    effect,
    effectBefore: beforeList,
    effectAfter: afterList,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: ids,
    exec() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setEffect(id, effect, afterList[index]!))
    },
    undo() {
      const doc = useDocumentStore()
      ids.forEach((id, index) => doc.setEffect(id, effect, beforeList[index]!))
    },
  }
}

/**
 * Build one `setGroupVisibility` command, or null when the group doesn't
 * resolve or is already at the target (a press that changes nothing).
 * Members' own visibility flags are never written.
 */
export function createSetGroupVisibilityCommand(
  groupId: GroupId,
  visible: boolean,
): SetGroupVisibilityCommand | null {
  const group = useDocumentStore().groups.value.find((g) => g.id === groupId)
  if (!group || group.visible === visible) return null
  const before = group.visible

  return {
    id: createCommandId(),
    kind: 'setGroupVisibility',
    groupId,
    visibleBefore: before,
    visibleAfter: visible,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    exec() {
      useDocumentStore().setGroupVisible(groupId, visible)
    },
    undo() {
      useDocumentStore().setGroupVisible(groupId, before)
    },
  }
}
