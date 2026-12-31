// composables/useHoldHotkey.ts
//
// Window-level wiring of a `hold` hotkey: `armed` is true while the entry's
// key is down (@doc docs/frontend/hotkeys.md#hold-gestures). Arming follows
// the dispatcher's own rules: silent under dialogs and in text fields, scope
// precedence, and the entry's availability.

import type { Ref } from 'vue'
import type { HotkeyId } from '@/types/hotkey'
import { comboFor, comboFromEvent } from '@/hotkeys/config'
import { hotkeysBlocked, isEditableTarget, resolveHotkey } from './useHotkeyDispatch'

/** Attach the listeners for good; call once per entry. */
export function attachHoldHotkey(id: HotkeyId, armed: Ref<boolean>): void {
  window.addEventListener('keydown', (event) => {
    // While armed, further presses of the held key are stale.
    if (event.repeat || armed.value || hotkeysBlocked()) return
    const pressed = comboFromEvent(event)
    if (!pressed || resolveHotkey(pressed, isEditableTarget(event))?.id !== id) return
    event.preventDefault()
    armed.value = true
  })
  window.addEventListener('keyup', (event) => {
    // Other modifiers may be let go first. Command ends the hold too: macOS
    // sends no keyup for a key released while Command is down.
    if (event.key === 'Meta' || event.key.toLowerCase() === comboFor(id)?.key) armed.value = false
  })
  // A key released in another window is never seen here.
  window.addEventListener('blur', () => {
    armed.value = false
  })
}
