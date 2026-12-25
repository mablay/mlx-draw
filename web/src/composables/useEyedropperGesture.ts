// composables/useEyedropperGesture.ts
//
// Window-level keydown/keyup wiring for the hold eyedropper gesture (default
// `w`) — the same attach-once pattern useHotkeyDispatch uses, with App.vue
// as the explicit mount point. The key is the registry's `eyedropper-hold`
// entry, a `hold` binding: its effective combo comes from the user's
// configuration (@doc docs/frontend/hotkeys.md#hold-gestures), but the
// dispatcher never runs it — the gesture needs a matching keyup to disarm,
// so both halves live together here. The dispatcher's guards are mirrored
// (destructive confirm modal and the shortcuts dialog block it; editable
// targets keep native text editing — `w` types text in the prompt
// textarea) plus the binding's own gate: the brush tool must be active.
//
// Armed state is session state (`useSessionState().eyedropperActive`); the
// magnifier, the brush cursor ring, and the brush tool's paint binding all
// read it. Disarm paths: keyup of `w` anywhere (the window listener keeps
// receiving keyup while the pointer is over the canvas), a tool switch, or
// the window losing focus (a held key is never seen again after blur).

import { watch } from 'vue'
import { comboFor, matchesHotkey } from '@/hotkeys/config'
import { isEditableTarget } from './useHotkeyDispatch'
import { useConfirmStore } from './useConfirmStore'
import { useHotkeysDialog } from './useHotkeysDialog'
import { useProjectBrowser } from './useProjectBrowser'
import { useProjectNameDialog } from './useProjectNameDialog'
import { useSessionState } from './useSessionState'

let listenersAttached = false

export function useEyedropperGesture(): void {
  if (listenersAttached) return
  if (typeof window === 'undefined') return
  listenersAttached = true

  const session = useSessionState()

  function onKeyDown(event: KeyboardEvent): void {
    if (event.repeat || !matchesHotkey(event, 'eyedropper-hold')) return
    // Already armed (or an auto-repeat slipped through): the gesture keys
    // on the held key, so further keydowns are stale — ignore entirely.
    if (session.eyedropperActive.value) return
    if (useConfirmStore().state.open) return
    if (useHotkeysDialog().open.value) return
    if (useProjectBrowser().open.value || useProjectNameDialog().state.open) return
    if (isEditableTarget(event)) return
    if (session.activeTool.value !== 'brush') return
    event.preventDefault()
    session.eyedropperActive.value = true
  }

  function onKeyUp(event: KeyboardEvent): void {
    // Releasing the key disarms regardless of modifiers (they may be let go first).
    const combo = comboFor('eyedropper-hold')
    if (!combo || event.key.toLowerCase() !== combo.key) return
    session.eyedropperActive.value = false
  }

  function onBlur(): void {
    session.eyedropperActive.value = false
  }

  // Leaving the brush tool disarms — the gesture is a brush-tool gesture,
  // and a stale armed flag would suppress painting after coming back.
  watch(
    () => session.activeTool.value,
    (tool) => {
      if (tool !== 'brush') session.eyedropperActive.value = false
    },
  )

  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onBlur)
}
