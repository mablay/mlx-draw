// src/selfchecks/cancel-work.spec.ts
//
// The cancel key (@doc docs/frontend/hotkeys.md#cancelling-running-work): it
// stops a running Describe without touching the prompt or showing an error,
// Expand's second question is not asked, a session or the open Models dialog
// takes the key first, a held key counts once, and the Generation Panel's
// prompt answers it while focused.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { CheckResult } from './sizes.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import { useDescribe } from '@/composables/useDescribe'
import { useLiquify } from '@/composables/useLiquify'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'

function press(target: EventTarget, repeat = false): boolean {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    repeat,
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

export async function runCancelWorkSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const { describing, describe, cancelDescribe } = useDescribe()
  const session = useSessionState()
  const models = useModelsDialog()
  const toasts = useToastStore()
  const toolBefore = session.activeTool.value
  let asked = 0
  let aborted = 0
  // A describe that only ends when its request is aborted.
  const restoreFetch = stubFetch((url, init) => {
    if (!url.endsWith('/describe')) return jsonResponse(503, {})
    asked += 1
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted += 1
        reject(new DOMException('aborted', 'AbortError'))
      })
    })
  })

  try {
    session.setActiveTool('select')
    check('nothing runs: Esc is left alone', press(window), false)

    const lastToast = Math.max(0, ...toasts.messages.map((t) => t.id))
    const answer = describe('data:image/png;base64,', true)
    check('describing', describing.value, true)
    check('a held key does not cancel', [press(window, true), describing.value], [true, true])
    models.open.value = true
    press(window)
    check('the Models dialog keeps its Esc', describing.value, true)
    models.open.value = false
    await nextTick()

    session.setActiveTool('liquify')
    await nextTick()
    check('a Liquify session is live', useLiquify().active.value, true)
    press(window)
    await nextTick()
    check(
      'the first press leaves the session only',
      [useLiquify().active.value, describing.value],
      [false, true],
    )
    press(window)
    check('the next press cancels Describe at once', describing.value, false)
    check('no prompt to use', await answer, null)
    check('one question asked, its request aborted', [asked, aborted], [1, 1])
    check(
      'a notice, no error',
      toasts.messages.filter((t) => t.id > lastToast).map((t) => t.message),
      ['Describe cancelled'],
    )

    session.setActiveTool('generate')
    session.replaceSelection([])
    await nextTick()
    const panel = document.querySelector('.generation-panel')
    const field = document.createElement('textarea')
    panel?.append(field)
    const second = describe('data:image/png;base64,', false)
    check('a focused panel field answers Esc', press(field), true)
    check('and cancels', [describing.value, await second], [false, null])
    check('with nothing running the field keeps its Esc', press(field), false)
    field.remove()
  } finally {
    cancelDescribe()
    models.open.value = false
    restoreFetch()
    session.setActiveTool(toolBefore)
    await nextTick()
  }
  return results
}
