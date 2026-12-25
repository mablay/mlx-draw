// composables/useConfirmStore.ts
//
// Module-singleton confirmation queue. Per @doc docs/ux-layout.md#layering-model
// the destructive confirm modal is generic — only the Upload action uses it
// in this shell, but centralising here means future actions can reuse it
// without prop-drilling a callback. One confirm at a time; a second request
// while one is open supersedes it (auto-rejects the in-flight one) — which
// matches the rest of the shell's "single job in flight" posture.

import { reactive } from 'vue'

export interface ConfirmRequest {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
}

interface Resolver {
  resolve: (value: boolean) => void
}

interface State {
  open: boolean
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
  resolver: Resolver | null
}

const state = reactive<State>({
  open: false,
  title: '',
  message: '',
  confirmLabel: 'Confirm',
  cancelLabel: 'Cancel',
  resolver: null,
})

export function useConfirmStore() {
  function ask(req: ConfirmRequest): Promise<boolean> {
    if (state.resolver) state.resolver.resolve(false)
    return new Promise<boolean>((resolve) => {
      state.title = req.title
      state.message = req.message
      state.confirmLabel = req.confirmLabel ?? 'Confirm'
      state.cancelLabel = req.cancelLabel ?? 'Cancel'
      state.resolver = { resolve }
      state.open = true
    })
  }

  function confirm(): void {
    if (!state.resolver) return
    state.resolver.resolve(true)
    state.resolver = null
    state.open = false
  }

  function cancel(): void {
    if (!state.resolver) return
    state.resolver.resolve(false)
    state.resolver = null
    state.open = false
  }

  return { state, ask, confirm, cancel }
}
