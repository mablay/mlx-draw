// composables/useGroupCollapse.ts
//
// Collapse state of the Sprites Panel's group headers. The state lives on
// each group record in the document (persisted with the project, changed
// outside the undo history — @doc docs/frontend/groups.md#sprites-panel); this
// composable is the panel- and selection-facing view of it.
//
// Scope discipline: only the panel display and the canvas click-selection
// semantics read the collapse state. Hit-testing, tools, and the marquee
// must not consult it — collapse is presentation + selection UX, not an
// input-layer concept.

import type { GroupId } from '@/types/canvas'
import { useDocumentStore } from './useDocumentStore'

export function useGroupCollapse() {
  const doc = useDocumentStore()

  function isCollapsed(groupId: GroupId): boolean {
    return doc.groups.value.find((group) => group.id === groupId)?.collapsed ?? false
  }

  function toggle(groupId: GroupId): void {
    doc.setGroupCollapsed(groupId, !isCollapsed(groupId))
  }

  /** Expand (used by cmd/ctrl+click semantics and panel interactions). */
  function expand(groupId: GroupId): void {
    doc.setGroupCollapsed(groupId, false)
  }

  return { isCollapsed, toggle, expand }
}
