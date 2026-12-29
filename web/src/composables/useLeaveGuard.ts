// composables/useLeaveGuard.ts
//
// Asks before the page is reloaded or closed over unapplied session work,
// Liquify strokes or Magic Mask points (@doc docs/liquify.md#the-session,
// @doc docs/magic-mask.md#the-session). Autosave keeps the document, but
// they are not part of it. The listener exists only while there is
// something to lose.

import { watch } from 'vue'
import { sessionHasWork } from './useToolSwitch'

function askBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault()
}

/** Wire once in App.vue. */
export function useLeaveGuard(): void {
  watch(
    sessionHasWork,
    (atStake) => {
      if (atStake) window.addEventListener('beforeunload', askBeforeLeaving)
      else window.removeEventListener('beforeunload', askBeforeLeaving)
    },
    { immediate: true, flush: 'sync' },
  )
}
