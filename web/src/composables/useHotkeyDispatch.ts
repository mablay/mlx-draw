// composables/useHotkeyDispatch.ts
//
// Window-level keydown dispatcher for the central hotkey table
// (src/hotkeys/registry.ts), matching each binding's effective combo from
// src/hotkeys/config.ts (@doc docs/frontend/hotkeys.md#dispatch). Attach-once module-level wiring — the same
// guard-flag + `typeof window` pattern useCommandStack used for its
// (since removed) undo/redo listener — with App.vue calling
// useHotkeyDispatch() in setup as the explicit mount point (no import
// side effects). HMR can double-attach if this module itself is
// hot-reloaded — same known limitation the stack listener had.
//
// Guards, in order: the destructive confirm modal and the open shortcuts,
// first-start, project browser and project name dialogs block every hotkey; editable targets keep native text editing — including meta-combos
// (cmd+z in the generation prompt textarea is text undo, not document
// undo); then, in scope precedence
// order (table order within a scope), the first binding whose effective
// combo matches AND whose availability condition holds runs. A matching
// combo with a false condition is skipped without preventDefault and the
// scan continues. A live `hold` binding (the eyedropper) ends the scan
// without running anything: its own gesture listener owns that key. Ctrl is
// normalized into 'meta' — tables never declare 'ctrl'.

import type { HotkeyBinding, HotkeyCombo } from '@/types/hotkey'
import { HOTKEY_SCOPE_PRECEDENCE } from '@/types/hotkey'
import { hotkeyBindings } from '@/hotkeys/registry'
import { comboFor, comboFromEvent, sameCombo } from '@/hotkeys/config'
import { useConfirmStore } from './useConfirmStore'
import { useFeatures } from './useFeatures'
import { useFirstStart } from './useFirstStart'
import { useHotkeysDialog } from './useHotkeysDialog'
import { useProjectBrowser } from './useProjectBrowser'
import { useProjectNameDialog } from './useProjectNameDialog'

let keyboardListenerAttached = false

/** The table in dispatch order: scope precedence first, table order within a scope (stable sort). */
const dispatchOrder: readonly HotkeyBinding[] = [...hotkeyBindings].sort(
  (a, b) => HOTKEY_SCOPE_PRECEDENCE.indexOf(a.scope) - HOTKEY_SCOPE_PRECEDENCE.indexOf(b.scope),
)

export function isEditableTarget(event: Event): boolean {
  const target = event.target
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  // A slider takes no typed text, so it must not swallow hotkeys.
  if (target instanceof HTMLInputElement && target.type === 'range') return false
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/** The binding a press resolves to: the first available match in dispatch order. */
export function resolveHotkey(pressed: HotkeyCombo, editable = false): HotkeyBinding | undefined {
  return dispatchOrder.find((binding) => {
    if (editable) return false
    const combo = comboFor(binding.id)
    return combo !== null && sameCombo(combo, pressed) && binding.available()
  })
}

/** Whether an open dialog keeps every hotkey silent. */
export function hotkeysBlocked(): boolean {
  return (
    useConfirmStore().state.open ||
    useFeatures().asked.value !== null ||
    useHotkeysDialog().open.value ||
    useFirstStart().blocking.value ||
    useProjectBrowser().open.value ||
    useProjectNameDialog().state.open
  )
}

function onKeyDown(event: KeyboardEvent): void {
  if (hotkeysBlocked()) return

  const pressed = comboFromEvent(event)
  if (!pressed) return
  const match = resolveHotkey(pressed, isEditableTarget(event))
  if (!match || match.kind === 'hold') return
  event.preventDefault()
  match.run({ event })
}

export function useHotkeyDispatch(): void {
  if (keyboardListenerAttached) return
  if (typeof window === 'undefined') return
  keyboardListenerAttached = true
  window.addEventListener('keydown', onKeyDown)
}
