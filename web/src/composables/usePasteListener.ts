// composables/usePasteListener.ts
//
// Window-level listener for the browser's native paste event — ⌘V, or
// Paste from the browser's Edit menu (@doc docs/frontend/clipboard.md#pasting).
// The native event is the one way a page receives clipboard contents
// without a permission prompt, which is why paste is not a hotkey table
// entry. Attach-once module wiring with App.vue as the explicit mount
// point, like useHotkeyDispatch.
//
// Guards, the same as the hotkey dispatcher's: the destructive confirm
// modal, the feature dialog and the shortcuts dialog block the paste, and an editable target
// (a text field, the text box editor) keeps the browser's own text paste.

import { pasteFromDataTransfer } from '@/application/clipboard'
import { useConfirmStore } from './useConfirmStore'
import { useFeatures } from './useFeatures'
import { useFirstStart } from './useFirstStart'
import { isEditableTarget } from './useHotkeyDispatch'
import { useHotkeysDialog } from './useHotkeysDialog'

let pasteListenerAttached = false

function onPaste(event: ClipboardEvent): void {
  if (useConfirmStore().state.open || useFeatures().asked.value !== null) return
  if (useFirstStart().blocking.value) return
  if (useHotkeysDialog().open.value) return
  if (isEditableTarget(event)) return
  const data = event.clipboardData
  if (!data) return
  event.preventDefault()
  void pasteFromDataTransfer(data)
}

export function usePasteListener(): void {
  if (pasteListenerAttached) return
  if (typeof window === 'undefined') return
  pasteListenerAttached = true
  window.addEventListener('paste', onPaste)
}
