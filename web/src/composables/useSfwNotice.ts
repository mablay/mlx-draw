// composables/useSfwNotice.ts
//
// Module-singleton notice for a generation that SFW mode stopped
// (@doc docs/frontend/panels.md#safe-mode). It is shown as a prominent
// banner until the user dismisses it — not a toast — and offers no way to
// bypass the block; switching the mode off happens in the menu.

import { ref } from 'vue'

const message = ref<string | null>(null)

export function useSfwNotice() {
  function show(text: string): void {
    message.value = text
  }
  function dismiss(): void {
    message.value = null
  }
  return { message, show, dismiss }
}
