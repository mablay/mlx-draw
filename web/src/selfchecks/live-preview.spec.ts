// src/selfchecks/live-preview.spec.ts
//
// Self-check fixtures for the live preview: what typing into the real prompt
// field sends, which picture shows and where, and when it ends or moves to
// the pending sprite of a submission. The socket, the job submission and the
// image decoding are stubbed; no backend needed.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useLivePreview } from '@/composables/useLivePreview'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { GenerationParams } from '@/types/canvas'
import { jsonResponse, stubFetch } from './backend.spec'
import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import type { CheckResult } from './sizes.spec'

const PREVIEW = 0x00
const PREVIEW_HIDDEN = 0x02

const PARAMS: GenerationParams = { prompt: '', seed: 7, seedMode: 'fixed', model: 'test-model' }

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function previewSockets(): FakeWebSocket[] {
  return FakeWebSocket.instances.filter((ws) => ws.url.endsWith('/live-preview'))
}

/** Every request sent so far, over all connections. */
function requests(): Record<string, unknown>[] {
  return previewSockets().flatMap((ws) =>
    ws.sent.map((text) => JSON.parse(text) as Record<string, unknown>),
  )
}

async function type(prompt: string): Promise<void> {
  const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')
  if (!field) throw new Error('the prompt field is not on the page')
  field.value = prompt
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
  const ws = previewSockets().at(-1)
  if (ws && ws.readyState === 0) ws.serverOpen()
  await flush()
}

async function frame(kind: number): Promise<void> {
  previewSockets().at(-1)?.serverFrame(kind)
  await flush()
}

export async function runLivePreviewSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const doc = useDocumentStore()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const stack = useCommandStack()
  const preview = useLivePreview()
  const showing = (): boolean => preview.shown.value !== null

  const before = {
    tool: session.activeTool.value,
    selection: new Set(session.selectedSpriteIds.value),
    mode: prefs.lastGenerationMode.value,
    params: prefs.lastGenerationParams.value,
    on: prefs.livePreview.value,
    undoDepth: stack.stack.value.undoable.length,
  }
  const [first, second] = doc.sprites.value
  if (!first || !second) throw new Error('the runner loads three sprites')

  const posted: Record<string, unknown>[] = []
  const restoreFetch = stubFetch((url, init) => {
    if (init?.method !== 'POST' || !url.endsWith('/jobs')) return jsonResponse(503, {})
    posted.push(JSON.parse(String((init.body as FormData).get('params'))))
    return jsonResponse(200, { job_id: 'live-preview-spec-job' })
  })
  const restoreWs = stubWebSocket()
  const decode = globalThis.createImageBitmap
  globalThis.createImageBitmap = (() => decode(new ImageData(448, 320))) as typeof createImageBitmap

  /** A fresh start: Generate on the second (rotated) sprite. */
  async function reset(params: Partial<GenerationParams> = {}): Promise<void> {
    preview.clear()
    FakeWebSocket.instances = []
    prefs.livePreview.value = true
    prefs.lastGenerationMode.value = 'generate'
    session.setActiveTool('generate')
    session.replaceSelection([second!.id])
    await flush()
    prefs.lastGenerationMode.value = 'generate'
    prefs.lastGenerationParams.value = { ...PARAMS, ...params }
    await flush()
  }

  try {
    // --- what typing sends ---
    await reset()
    check('selecting sends nothing', requests().length, 0)
    await type('a cat')
    const [sent] = requests()
    check(
      'typing sends the generate request',
      [sent?.mode, sent?.prompt, sent?.seed, sent?.width, sent?.height],
      ['generate', 'a cat', 7, 1024, 1024],
    )
    check('no picture before the first frame', showing(), false)
    await type('a cat ')
    check('a space at the end sends nothing', requests().length, 1)
    await type('a cat on')
    check(
      'the next word goes over the same socket',
      [requests().length, previewSockets().length],
      [2, 1],
    )

    // --- pictures, place and errors ---
    const undoDepth = stack.stack.value.undoable.length
    await frame(PREVIEW)
    const shown = preview.shown.value
    check(
      'the picture fills the rotated sprite',
      shown && [shown.x, shown.y, shown.rotation, shown.width * shown.scaleX].map(Math.round),
      [620, 320, -8, 256],
    )
    check(
      'the document and the history are untouched',
      [doc.sprites.value.length, stack.stack.value.undoable.length],
      [3, undoDepth],
    )
    await frame(PREVIEW_HIDDEN)
    check('a hidden picture is explained', preview.problem.value, 'Hidden by SFW mode')
    previewSockets()[0]?.serverText({ type: 'error', message: 'Model not found' })
    check('an error is explained', preview.problem.value, 'Model not found')
    prefs.lastGenerationParams.value = { ...prefs.lastGenerationParams.value, seed: 8 }
    await flush()
    check('a new seed renews the picture', requests().at(-1)?.seed, 8)

    // --- what ends it ---
    session.replaceSelection([first.id])
    await flush()
    check('another selection ends it', showing(), false)

    await reset()
    await type('a cat')
    await frame(PREVIEW)
    prefs.lastGenerationMode.value = 'refine'
    await flush()
    check('another mode ends it', showing(), false)

    await reset()
    await type('a cat')
    await frame(PREVIEW)
    check('it shows before Esc', showing(), true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }))
    await flush()
    check('Esc hides it', showing(), false)
    await type('a cat on')
    await frame(PREVIEW)
    check('the next key brings it back', showing(), true)
    await type('')
    check('an empty prompt ends it', showing(), false)

    await reset()
    await type('a cat')
    prefs.sfwMode.value = !prefs.sfwMode.value
    await flush()
    await frame(PREVIEW)
    prefs.sfwMode.value = !prefs.sfwMode.value
    check('a picture asked for before an SFW change never shows', showing(), false)

    await reset()
    prefs.livePreview.value = false
    await flush()
    await type('a dog')
    check('switched off, typing sends nothing', previewSockets().length, 0)

    // --- a submission ---
    await reset({ seedMode: 'random' })
    await type('a cat')
    await frame(PREVIEW)
    const submission = useJobsStore().submitGenerate(second.id, prefs.lastGenerationParams.value)
    await flush()
    check('preview and submission share the random seed', posted[0]?.seed, requests()[0]?.seed)
    check(
      'the picture moves to the pending sprite',
      [showing(), submission.submitted && session.selectedSpriteIds.value.has(submission.spriteId)],
      [true, true],
    )
    const sentBefore = requests().length
    await type('a cat on a mat')
    check('typing during the job sends nothing', requests().length, sentBefore)
    check('and keeps the picture', showing(), true)
    const jobSocket = FakeWebSocket.instances.find((ws) => ws.url.includes('/jobs/'))
    jobSocket?.serverOpen()
    jobSocket?.serverFrame(PREVIEW)
    await flush()
    check("the job's first own picture replaces it", showing(), false)
    jobSocket?.serverText({ type: 'cancelled' })
    await flush()
    session.replaceSelection([second.id])
    await flush()
    prefs.lastGenerationMode.value = 'generate'
    prefs.lastGenerationParams.value = { ...PARAMS, seedMode: 'random' }
    await type('a bird')
    const last = requests().at(-1)
    check(
      'after the job, typing asks again with a new seed',
      [last?.prompt, last?.seed !== posted[0]?.seed],
      ['a bird', true],
    )
  } finally {
    preview.clear()
    for (const ws of FakeWebSocket.instances) {
      if (ws.url.includes('/jobs/')) ws.serverText({ type: 'cancelled' })
    }
    await flush()
    while (stack.stack.value.undoable.length > before.undoDepth) stack.undo()
    globalThis.createImageBitmap = decode
    restoreWs()
    restoreFetch()
    session.setActiveTool(before.tool)
    session.replaceSelection(before.selection)
    prefs.livePreview.value = before.on
    await flush()
    prefs.lastGenerationMode.value = before.mode
    prefs.lastGenerationParams.value = before.params
  }
  return results
}
