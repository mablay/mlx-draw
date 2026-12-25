// composables/useDocumentReader.ts
//
// The UI read projection of the active document: the same reactive state
// the write store exposes, minus every mutator. Components, hotkeys, and
// tools read the document through this composable; all writes route
// through the application entry points (`dispatchAction` for semantic
// intents, `commitPreparedCommand` for raster-backed prepared commands,
// `applySpriteRename`/`applyGroupRename` for the shared rename
// transition) — see src/application/actions.ts. The lint configuration
// enforces the boundary.
//
// Delegate, not copy: every member is the write store's own reactive
// reference, so readers see exactly what the writers see.

import { useDocumentStore } from './useDocumentStore'

export function useDocumentReader() {
  const store = useDocumentStore()
  return {
    /** The whole reactive document (sprites, groups, canvas settings). */
    document: store.document,
    /** The sprite list in z-order — the array order IS the z-order. */
    sprites: store.sprites,
    /** The group records (contiguous z-blocks). */
    groups: store.groups,
    /** Canvas settings: pan/zoom (persisted), snap, canvas frame. */
    canvasSettings: store.canvasSettings,
    /** The group a sprite belongs to, or undefined for a loose sprite. */
    findGroupOf: store.findGroupOf,
    /** The fitted flatten read (export/download rendering). */
    flattenFitted: store.flattenFitted,
  }
}
