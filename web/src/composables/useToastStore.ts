// composables/useToastStore.ts
//
// Ephemeral status messages per ux-layout "Toast / Status
// Line". Auto-dismissed after a few seconds.

import { reactive } from 'vue'

export type ToastKind = 'info' | 'error'

interface Toast {
  id: number
  message: string
  kind: ToastKind
}

interface State {
  messages: Toast[]
}

const state = reactive<State>({ messages: [] })
const DEFAULT_TTL = 3500

export function useToastStore() {
  function push(message: string, kind: ToastKind = 'info'): void {
    const toast: Toast = { id: Date.now() + Math.random(), message, kind }
    state.messages.push(toast)
    setTimeout(() => dismiss(toast.id), DEFAULT_TTL)
  }

  function dismiss(id: number): void {
    const index = state.messages.findIndex((t) => t.id === id)
    if (index >= 0) state.messages.splice(index, 1)
  }

  return {
    messages: state.messages,
    push,
    dismiss,
  }
}
