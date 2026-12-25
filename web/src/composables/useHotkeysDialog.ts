// composables/useHotkeysDialog.ts
//
// Open state of the Keyboard Shortcuts dialog
// (@doc docs/frontend/hotkeys.md#the-shortcuts-dialog). Module singleton,
// same pattern as useModelsDialog: the burger menu row opens it, the hotkey
// dispatcher and the eyedropper gesture stay silent while it is open, and
// the dialog itself handles Esc and key capture.

import { ref } from 'vue'

const open = ref(false)

export function useHotkeysDialog() {
  function openShortcuts(): void {
    open.value = true
  }
  function closeShortcuts(): void {
    open.value = false
  }
  return { open, openShortcuts, closeShortcuts }
}
