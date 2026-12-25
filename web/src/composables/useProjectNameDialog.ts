// composables/useProjectNameDialog.ts
//
// The Project name dialog (@doc docs/frontend/projects-folder.md#saving):
// asked on the first save of a project that has no file in the projects
// folder yet. Module singleton with a promise-returning `ask`, the pattern
// of useConfirmStore: one request at a time, a new one cancels the open
// one. The caller's `validate` runs on confirm and can keep the dialog
// open with an inline error (a name already taken in the folder).

import { reactive } from 'vue'

export interface ProjectNameRequest {
  /** The prefilled name. */
  initial: string
  /** Resolves an error message to keep the dialog open, or null to accept. */
  validate: (name: string) => Promise<string | null>
}

interface State {
  open: boolean
  name: string
  error: string | null
  checking: boolean
  request: ProjectNameRequest | null
  resolve: ((name: string | null) => void) | null
}

const state = reactive<State>({
  open: false,
  name: '',
  error: null,
  checking: false,
  request: null,
  resolve: null,
})

function settle(name: string | null): void {
  const resolve = state.resolve
  state.open = false
  state.request = null
  state.resolve = null
  state.checking = false
  state.error = null
  resolve?.(name)
}

export function useProjectNameDialog() {
  /** Ask for a name; resolves the accepted (trimmed) name, or null when cancelled. */
  function ask(request: ProjectNameRequest): Promise<string | null> {
    if (state.resolve) settle(null)
    return new Promise((resolve) => {
      state.name = request.initial
      state.error = null
      state.checking = false
      state.request = request
      state.resolve = resolve
      state.open = true
    })
  }

  async function confirm(): Promise<void> {
    const request = state.request
    if (!request || state.checking) return
    const name = state.name.trim()
    if (name === '') {
      state.error = 'Enter a name'
      return
    }
    state.checking = true
    const error = await request
      .validate(name)
      .catch((failure: unknown) => (failure instanceof Error ? failure.message : String(failure)))
    if (state.request !== request) return
    state.checking = false
    if (error) state.error = error
    else settle(name)
  }

  function cancel(): void {
    if (state.resolve) settle(null)
  }

  return { state, ask, confirm, cancel }
}
