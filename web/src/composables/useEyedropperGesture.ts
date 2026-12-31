// composables/useEyedropperGesture.ts
//
// The hold eyedropper gesture (default `w`), mounted once by App.vue. The
// key handling is the shared hold wiring (composables/useHoldHotkey.ts); the
// registry entry's availability limits it to the brush tool.
//
// Armed state is session state (`useSessionState().eyedropperActive`); the
// magnifier, the brush cursor ring, and the brush tool's paint binding all
// read it.

import { watch } from 'vue'
import { attachHoldHotkey } from './useHoldHotkey'
import { useSessionState } from './useSessionState'

let listenersAttached = false

export function useEyedropperGesture(): void {
  if (listenersAttached) return
  if (typeof window === 'undefined') return
  listenersAttached = true

  const session = useSessionState()
  attachHoldHotkey('eyedropper-hold', session.eyedropperActive)

  // Leaving the brush tool disarms — the gesture is a brush-tool gesture,
  // and a stale armed flag would suppress painting after coming back.
  watch(
    () => session.activeTool.value,
    (tool) => {
      if (tool !== 'brush') session.eyedropperActive.value = false
    },
  )
}
