// application/rename.ts
//
// The shared rename transition — the one non-command path a sprite,
// group or document name changes through. Renames are deliberately not undoable
// (plain state ops, like viewport pan/zoom): an undo that resurrected an
// old name would clobber caption-driven naming semantics for no benefit.
//
// Registered as the `sprite-rename` / `group-rename` action handlers and
// separately callable so asynchronous effects (auto/manual captioning
// after generation completes) can reuse the same transition without a
// dispatch cycle — see composables/useSpriteName.ts.

import type { GroupId, SpriteId } from '@/types/canvas'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { recordDocumentTransition } from './journal'

/** Set a sprite's display name; null clears it (the UI falls back to the id slice). */
export function applySpriteRename(spriteId: SpriteId, name: string | null): void {
  useDocumentStore().rename(spriteId, name)
  recordDocumentTransition('sprite-rename', `sprite ${spriteId} renamed to ${JSON.stringify(name)}`)
}

/** Set a group's display name (groups are never unnamed — callers own that rule). */
export function applyGroupRename(groupId: GroupId, name: string): void {
  useDocumentStore().renameGroup(groupId, name)
  recordDocumentTransition('group-rename', `group ${groupId} renamed to ${JSON.stringify(name)}`)
}

/** Set the document's name; an unchanged name records nothing. */
export function applyDocumentRename(name: string): void {
  const doc = useDocumentStore()
  if (doc.document.value.name === name) return
  doc.setDocumentName(name)
  recordDocumentTransition('document-rename', `document renamed to ${JSON.stringify(name)}`)
}
