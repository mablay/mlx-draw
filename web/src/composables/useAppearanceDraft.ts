// composables/useAppearanceDraft.ts
//
// Application-owned slider draft sessions for the Sprites Panel's
// appearance sliders: sprite opacity and each sprite effect. One slider
// gesture is exactly one history entry, over one sprite or over the whole
// selection:
//
// - pointer-down captures a draft — the property, the target sprite ids,
//   and each sprite's before value (no history yet);
// - `input` executes only that draft transition — a direct write of the
//   same value to every target through the store funnel for live preview,
//   never a command;
// - pointer-up commits one command from the captured before values (a
//   gesture that changed nothing commits nothing);
// - pointer-cancel / Escape / unmount without commit restores every before
//   value with no history entry;
// - keyboard adjustment has no pointer events: the first `input` starts an
//   implicit draft (capturing the store's current values as before), and
//   the `change` event commits through the normal path.
//
// The draft is a module singleton — only one slider can be dragged at a
// time. The window pointerup/pointercancel listeners belong here: a release
// outside the slider element still commits.
// (@doc docs/frontend/sprite-effects.md#sprites-panel)

import { computed, reactive } from 'vue'
import type { SpriteEffectKey, SpriteId } from '@/types/canvas'
import { clampOpacity } from '@/lib/clamp'
import { clampEffect } from '@/canvas/effects'
import { useCommandStack } from './useCommandStack'
import { useDocumentStore } from './useDocumentStore'
import {
  createSetSpriteEffectCommand,
  createSetSpriteOpacityCommand,
  type SpriteScalarUpdate,
} from './useAppearanceCommands'

/** An appearance scalar a slider edits: the sprite's opacity or one effect. */
export type AppearanceProperty = 'opacity' | SpriteEffectKey

/** Which slider a draft session / event refers to. */
export interface AppearanceDraftRef {
  property: AppearanceProperty
  spriteIds: readonly SpriteId[]
}

interface DraftEntry {
  spriteId: SpriteId
  before: number
}

interface Draft {
  property: AppearanceProperty
  entries: DraftEntry[]
}

const state = reactive<{ draft: Draft | null }>({ draft: null })

function clampProperty(property: AppearanceProperty, value: number): number {
  return property === 'opacity' ? clampOpacity(value) : clampEffect(property, value)
}

function sameTargets(draft: Draft, ref: AppearanceDraftRef): boolean {
  if (draft.property !== ref.property) return false
  if (draft.entries.length !== ref.spriteIds.length) return false
  return draft.entries.every((entry, index) => entry.spriteId === ref.spriteIds[index])
}

/** A sprite's live value of the property, or null when it no longer resolves. */
export function readAppearance(spriteId: SpriteId, property: AppearanceProperty): number | null {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === spriteId)
  if (!sprite) return null
  return property === 'opacity' ? sprite.opacity : sprite.effects[property]
}

function readEntries(ref: AppearanceDraftRef): DraftEntry[] {
  const entries: DraftEntry[] = []
  for (const spriteId of ref.spriteIds) {
    const before = readAppearance(spriteId, ref.property)
    if (before !== null) entries.push({ spriteId, before })
  }
  return entries
}

function writeStore(property: AppearanceProperty, spriteId: SpriteId, value: number): void {
  const store = useDocumentStore()
  if (property === 'opacity') store.setOpacity(spriteId, value)
  else store.setEffect(spriteId, property, value)
}

/** Push one command for the property from per-sprite before values to `after`. */
function pushCommand(property: AppearanceProperty, entries: DraftEntry[], after: number): void {
  const updates: SpriteScalarUpdate[] = entries.map((entry) => ({
    spriteId: entry.spriteId,
    before: entry.before,
    after,
  }))
  const command =
    property === 'opacity'
      ? createSetSpriteOpacityCommand(updates)
      : createSetSpriteEffectCommand(property, updates)
  if (command) useCommandStack().push(command)
}

function beginFor(ref: AppearanceDraftRef): void {
  // A still-active draft for another target is flushed first (one entry).
  commitCurrent()
  const entries = readEntries(ref)
  if (entries.length === 0) return
  state.draft = { property: ref.property, entries }
}

/**
 * Commit the active draft at the store's current value — the window
 * pointerup path (the release may land outside the slider element). Every
 * target holds the same previewed value, so the first live one is the
 * target value. Nothing active, nothing pushed.
 */
function commitCurrent(): void {
  const draft = state.draft
  if (!draft) return
  state.draft = null
  for (const entry of draft.entries) {
    const current = readAppearance(entry.spriteId, draft.property)
    if (current === null) continue
    pushCommand(draft.property, draft.entries, current)
    return
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerup', () => commitCurrent())
  window.addEventListener('pointercancel', () => cancelAppearanceDraft())
}

export function useAppearanceDraft() {
  /** Whether any slider gesture is in progress. */
  const active = computed(() => state.draft !== null)

  /** Pointer-down on a slider: capture the draft values. */
  function begin(ref: AppearanceDraftRef): void {
    beginFor(ref)
  }

  /**
   * Live preview for an `input` event: clamps the value and writes it to
   * every target (no history). When no draft is active — the keyboard
   * path, whose `input` events have no preceding pointer-down — an
   * implicit draft starts first, capturing the current values as before.
   */
  function preview(ref: AppearanceDraftRef, raw: number): void {
    if (!state.draft) beginFor(ref)
    const draft = state.draft
    if (!draft || !sameTargets(draft, ref)) return
    const value = clampProperty(draft.property, raw)
    for (const entry of draft.entries) writeStore(draft.property, entry.spriteId, value)
  }

  /**
   * The `change` commit, and the path for one-shot sets such as a reset.
   * With an active draft for these targets, one command is pushed from the
   * captured before values (the pointer path already committed on
   * pointerup, so its late `change` is a no-op here). With no active draft,
   * a command from the current values to the given value is pushed — a
   * no-op unless some value actually differs.
   */
  function commit(ref: AppearanceDraftRef, raw: number): void {
    const draft = state.draft
    if (draft && sameTargets(draft, ref)) {
      state.draft = null
      pushCommand(draft.property, draft.entries, clampProperty(draft.property, raw))
      return
    }
    if (draft) commitCurrent() // flush a stale draft for another target
    const entries = readEntries(ref)
    if (entries.length === 0) return
    pushCommand(ref.property, entries, clampProperty(ref.property, raw))
  }

  return { active, begin, preview, commit }
}

/**
 * Abort the active draft (pointer-cancel, Escape, component unmount):
 * restore every before value with no history entry. Nothing active,
 * nothing happens.
 */
export function cancelAppearanceDraft(): void {
  const draft = state.draft
  if (!draft) return
  state.draft = null
  for (const entry of draft.entries) writeStore(draft.property, entry.spriteId, entry.before)
}
