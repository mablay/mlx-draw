// composables/useSaveProgress.ts
//
// Progress of the running explicit "Save project", shown by the toast stack
// as a status line with a progress bar
// (@doc docs/frontend/projects-folder.md#save-progress). Encoding reports
// each finished sprite (its content and mask; the cover is not counted);
// writing the file and the browser-storage copy is one final, unmeasured
// stage. Autosave does not report here — it runs silently.

import { computed, reactive } from 'vue'

type SavePhase = 'idle' | 'encoding' | 'writing'

interface State {
  phase: SavePhase
  done: number
  total: number
}

const state = reactive<State>({ phase: 'idle', done: 0, total: 0 })

/**
 * Resolves after the browser has painted the current DOM state — or after a
 * short timeout, since a hidden tab runs no animation frames.
 */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 100)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      }),
    )
  })
}

export function useSaveProgress() {
  /**
   * Enter the encoding phase, then wait for a paint, so the indicator is on
   * screen before the synchronous cover flatten occupies the main thread.
   */
  async function begin(): Promise<void> {
    state.phase = 'encoding'
    state.done = 0
    state.total = 0
    await afterPaint()
  }

  function report(done: number, total: number): void {
    state.done = done
    state.total = total
  }

  function writing(): void {
    state.phase = 'writing'
  }

  function end(): void {
    state.phase = 'idle'
  }

  /** 0..1 of the encoding; writing counts as complete encoding. */
  const fraction = computed(() => {
    if (state.phase === 'writing') return 1
    return state.total > 0 ? state.done / state.total : 0
  })

  return {
    state,
    fraction,
    active: computed(() => state.phase !== 'idle'),
    begin,
    report,
    writing,
    end,
  }
}
