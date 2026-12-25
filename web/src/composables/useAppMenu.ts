// composables/useAppMenu.ts
//
// Open state of the burger menu (top left). Module singleton, same pattern
// as useSetupCheck: the menu component, the Esc hotkey, and callers that
// reveal the backend section all share these refs. The backend section is
// an inline accordion inside the menu; closing the menu while the first-run
// notice was shown marks that notice as seen.

import { ref } from 'vue'
import { useUiPrefs } from './useUiPrefs'

const open = ref(false)
const backendExpanded = ref(false)

export function useAppMenu() {
  const prefs = useUiPrefs()

  function openMenu(options: { expandBackend?: boolean } = {}): void {
    open.value = true
    if (options.expandBackend) backendExpanded.value = true
  }
  function closeMenu(): void {
    if (!open.value) return
    open.value = false
    prefs.setupCheckSeen.value = true
  }
  function toggleMenu(): void {
    if (open.value) closeMenu()
    else openMenu()
  }

  return { open, backendExpanded, openMenu, closeMenu, toggleMenu }
}
