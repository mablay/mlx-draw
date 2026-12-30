// src/selfchecks/jobs.spec.ts
//
// Self-check fixtures for the job transport.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Both `fetch` and `WebSocket` (plus `createImageBitmap`) are stubbed — no
// backend needs to be running, and the fixtures are Node-safe (runnable via
// vite ssrLoadModule).

import { submitJob } from '@/backend/jobs'
import type { BackendError } from '@/backend/base'
import type { JobCallbacks, JobDoneMeta, SubmitJobArgs } from '@/backend/jobs'
import type { CheckResult } from './sizes.spec'
import { jsonResponse, stubFetch } from './backend.spec'

// --- fake WebSocket ----------------------------------------------------------

interface FakeMessageEvent {
  data: string | ArrayBuffer
}

// Exported for sibling self-checks and the testgfx smoke probe that drive
// the job transport (they reuse the fake WebSocket + fetch stubs).
export class FakeWebSocket {
  static instances: FakeWebSocket[] = []

  url: string
  binaryType = 'blob'
  readyState = 0 // CONNECTING until the server-side open simulation
  onopen: (() => void) | null = null
  onmessage: ((event: FakeMessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {}

  // --- server-side simulation helpers ---

  serverOpen(): void {
    this.readyState = 1
    this.onopen?.()
  }

  serverText(event: unknown): void {
    this.onmessage?.({ data: JSON.stringify(event) })
  }

  serverFrame(kind: number): void {
    const bytes = new Uint8Array(2)
    bytes[0] = kind
    bytes[1] = 0x42 // payload marker
    this.onmessage?.({ data: bytes.buffer })
  }

  serverClose(): void {
    this.onclose?.()
  }
}

export function stubWebSocket(): () => void {
  const original = globalThis.WebSocket
  FakeWebSocket.instances = []
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  return () => {
    globalThis.WebSocket = original
  }
}

function stubCreateImageBitmap(): {
  blobs: Blob[]
  restore: () => void
} {
  const original = globalThis.createImageBitmap
  const blobs: Blob[] = []
  globalThis.createImageBitmap = ((blob: Blob) => {
    blobs.push(blob)
    return Promise.resolve({ width: 1, height: 1, close: () => {} } as unknown as ImageBitmap)
  }) as typeof createImageBitmap
  return {
    blobs,
    restore: () => {
      globalThis.createImageBitmap = original
    },
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

// --- fixtures ----------------------------------------------------------------

const SCHEDULE = { kind: 'normal', steps: 4, timestep_offset: 0, slope: 1 } as const

function generateArgs(): SubmitJobArgs {
  return {
    mode: 'generate',
    model: 'test-model',
    prompt: 'hello',
    seed: 7,
    schedule: { ...SCHEDULE },
    width: 1024,
    height: 1024,
  }
}

function extractBlob(): Blob {
  return new Blob([new Uint8Array([1])], { type: 'image/png' })
}

interface Recorded {
  previews: number
  progress: Array<[number, number]>
  complete: Array<{ bitmap: ImageBitmap; meta: JobDoneMeta }>
  hiddenPreviews: number
  cancelled: number
  blocked: Array<[string, string]>
  failed: unknown[]
}

function recordCallbacks(): { cb: JobCallbacks; record: Recorded } {
  const record: Recorded = {
    previews: 0,
    hiddenPreviews: 0,
    progress: [],
    complete: [],
    cancelled: 0,
    blocked: [],
    failed: [],
  }
  const cb: JobCallbacks = {
    onPreviewFrame(_bitmap, hidden) {
      record.previews += 1
      if (hidden) record.hiddenPreviews += 1
    },
    onProgress(step, total) {
      record.progress.push([step, total])
    },
    onComplete(bitmap, meta) {
      record.complete.push({ bitmap, meta })
    },
    onCancelled() {
      record.cancelled += 1
    },
    onBlocked(message, stage) {
      record.blocked.push([message, stage])
    },
    onFailed(err) {
      record.failed.push(err)
    },
  }
  return { cb, record }
}

interface Submitted {
  url: string
  method: string
  form: FormData
}

function stubJobsFetch(response: () => Response): { submitted: Submitted[]; restore: () => void } {
  const submitted: Submitted[] = []
  const restore = stubFetch((url, init) => {
    const form = init?.body
    submitted.push({
      url,
      method: init?.method ?? 'GET',
      form: form instanceof FormData ? form : new FormData(),
    })
    return response()
  })
  return { submitted, restore }
}

async function submitHappyPathFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const restoreWs = stubWebSocket()
  const decode = stubCreateImageBitmap()
  const { submitted, restore: restoreFetch } = stubJobsFetch(() =>
    jsonResponse(200, { job_id: 'j1' }),
  )
  try {
    const { cb, record } = recordCallbacks()
    const handle = submitJob(generateArgs(), cb)
    await flush()

    check(
      'submit is a multipart POST to /jobs',
      submitted.length === 1 &&
        submitted.at(0)?.method === 'POST' &&
        submitted.at(0)?.url.endsWith('/jobs') === true,
      submitted.map((s) => `${s.method} ${s.url}`).join(','),
      'POST …/jobs',
    )
    const form = submitted.at(0)?.form ?? new FormData()
    const params = JSON.parse(String(form.get('params'))) as Record<string, unknown>
    check(
      'generate params carry the strict field set',
      params['mode'] === 'generate' &&
        params['model'] === 'test-model' &&
        params['seed'] === 7 &&
        params['width'] === 1024 &&
        params['height'] === 1024 &&
        JSON.stringify(params['schedule']) === JSON.stringify(SCHEDULE) &&
        JSON.stringify(params['lora']) === JSON.stringify({ asset_id: 'dmd2', strength: 1 }) &&
        !('feather' in params) &&
        !('start_sigma' in params),
      JSON.stringify(params),
      'mode/model/prompt/seed/schedule/lora/width/height only',
    )
    check(
      'generate form has no extract/mask parts',
      !form.has('extract_png') && !form.has('mask_png'),
      `${String(form.has('extract_png'))}/${String(form.has('mask_png'))}`,
      'false/false',
    )

    const ws = FakeWebSocket.instances.at(-1)
    const wsBase = `ws://${window.location.hostname}:${import.meta.env.VITE_BACKEND_PORT || '8788'}`
    check(
      'stream ws targets the backend ws base',
      ws !== undefined && ws.url === `${wsBase}/jobs/j1/stream`,
      ws?.url ?? 'no ws',
      `${wsBase}/jobs/j1/stream`,
    )
    ws?.serverOpen()
    ws?.serverText({ type: 'progress', step: 2, total_steps: 4 })
    ws?.serverFrame(0x00)
    await flush()
    ws?.serverText({
      type: 'done',
      token_counts: { prompt: { clip_l: 3, clip_bigg: 3 }, negative: { clip_l: 0, clip_bigg: 0 } },
      step_seconds: [0.5, 0.6, 0.7, 0.8],
    })
    ws?.serverFrame(0x01)
    await flush()
    ws?.serverClose()

    const progressAt = record.progress.at(0)
    check(
      'progress event routes step/total',
      record.progress.length === 1 && progressAt?.[0] === 2 && progressAt?.[1] === 4,
      JSON.stringify(record.progress),
      '[[2,4]]',
    )
    const previewBlob = decode.blobs.at(0)
    const finalBlob = decode.blobs.at(1)
    check(
      'preview frame decoded as JPEG, final as PNG',
      decode.blobs.length === 2 &&
        previewBlob?.type === 'image/jpeg' &&
        finalBlob?.type === 'image/png',
      decode.blobs.map((b) => b.type).join(','),
      'image/jpeg,image/png',
    )
    check('preview callback fired once', record.previews === 1, String(record.previews), '1')
    const completion = record.complete[0]
    check(
      'final frame completes with done metadata',
      record.complete.length === 1 &&
        completion !== undefined &&
        completion.meta.token_counts.prompt.clip_l === 3 &&
        completion.meta.token_counts.negative.clip_bigg === 0 &&
        completion.meta.step_seconds.length === 4 &&
        completion.meta.encode_cache === undefined &&
        completion.meta.preservation === undefined,
      completion === undefined ? 'no completion' : JSON.stringify(completion.meta),
      'token_counts + step_seconds only',
    )
    check(
      'terminal state: no failed/cancelled, no cancel message',
      record.failed.length === 0 && record.cancelled === 0 && (ws?.sent.length ?? 1) === 0,
      `failed=${record.failed.length}, cancelled=${record.cancelled}, sent=${ws?.sent.length ?? '?'}`,
      '0, 0, 0',
    )
    void handle
  } finally {
    restoreFetch()
    decode.restore()
    restoreWs()
  }
  return results
}

async function cancelFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const restoreWs = stubWebSocket()
  const decode = stubCreateImageBitmap()
  const { restore: restoreFetch } = stubJobsFetch(() => jsonResponse(200, { job_id: 'j2' }))
  try {
    // Cancel requested before the stream opens: queued and flushed on open.
    const beforeOpen = recordCallbacks()
    const handleEarly = submitJob(
      {
        mode: 'redraw',
        model: 'm',
        prompt: 'p',
        seed: 1,
        schedule: { ...SCHEDULE },
        extract: extractBlob(),
        autoColor: false,
      },
      beforeOpen.cb,
    )
    await flush()
    const wsEarly = FakeWebSocket.instances.at(-1)
    handleEarly.cancel()
    check(
      'cancel before open holds the message until the socket opens',
      wsEarly !== undefined && wsEarly.sent.length === 0,
      wsEarly?.sent.length === undefined ? 'no ws' : String(wsEarly.sent.length),
      '0',
    )
    wsEarly?.serverOpen()
    check(
      'cancel queued before open is sent on open',
      wsEarly?.sent.length === 1 && wsEarly.sent[0] === '{"cancel": true}',
      JSON.stringify(wsEarly?.sent ?? []),
      '["{"cancel": true}"]',
    )

    // Cancel after open: sent immediately; a second call is a no-op; the
    // cancelled event terminates cleanly (no stream_closed failure).
    const afterOpen = recordCallbacks()
    const handleLate = submitJob(
      {
        mode: 'redraw',
        model: 'm',
        prompt: 'p',
        seed: 1,
        schedule: { ...SCHEDULE },
        extract: extractBlob(),
        feather: 10,
        startSigma: 2,
        autoColor: false,
      },
      afterOpen.cb,
    )
    await flush()
    const wsLate = FakeWebSocket.instances.at(-1)
    wsLate?.serverOpen()
    handleLate.cancel()
    handleLate.cancel()
    check(
      'cancel after open sends exactly once',
      wsLate?.sent.length === 1 && wsLate.sent[0] === '{"cancel": true}',
      JSON.stringify(wsLate?.sent ?? []),
      '["{"cancel": true}"]',
    )
    wsLate?.serverText({ type: 'cancelled' })
    wsLate?.serverClose()
    await flush()
    check(
      'cancelled event runs onCancelled and blocks the close failure',
      afterOpen.record.cancelled === 1 && afterOpen.record.failed.length === 0,
      `cancelled=${afterOpen.record.cancelled}, failed=${afterOpen.record.failed.length}`,
      '1, 0',
    )
  } finally {
    restoreFetch()
    decode.restore()
    restoreWs()
  }
  return results
}

async function failureFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const restoreWs = stubWebSocket()
  const decode = stubCreateImageBitmap()
  try {
    // Typed error event → onFailed(BackendError).
    {
      const { restore: restoreFetch } = stubJobsFetch(() => jsonResponse(200, { job_id: 'j3' }))
      const { cb, record } = recordCallbacks()
      submitJob(generateArgs(), cb)
      await flush()
      const ws = FakeWebSocket.instances.at(-1)
      ws?.serverOpen()
      ws?.serverText({ type: 'error', code: 'invalid_params', message: 'bad params' })
      ws?.serverClose()
      await flush()
      restoreFetch()
      const err = record.failed[0] as BackendError | undefined
      check(
        'error event → typed BackendError failure',
        err instanceof Error &&
          (err as BackendError).code === 'invalid_params' &&
          err.message === 'bad params' &&
          record.failed.length === 1,
        err instanceof Error ? `${(err as BackendError).code}: ${err.message}` : 'no error',
        'invalid_params: bad params',
      )
    }

    // SFW screening: a hidden preview frame (0x02) is flagged, and a
    // blocked event is its own terminal — not a failure, not a cancel.
    {
      const { restore: restoreFetch } = stubJobsFetch(() => jsonResponse(200, { job_id: 'j3b' }))
      const { cb, record } = recordCallbacks()
      submitJob(generateArgs(), cb)
      await flush()
      const ws = FakeWebSocket.instances.at(-1)
      ws?.serverOpen()
      ws?.serverFrame(0x00)
      ws?.serverFrame(0x02)
      await flush()
      ws?.serverText({
        type: 'blocked',
        code: 'nsfw_blocked',
        stage: 'step',
        message: 'stopped by SFW mode',
      })
      ws?.serverClose()
      await flush()
      restoreFetch()
      check(
        'blocked event → onBlocked(message, stage); hidden preview flagged',
        record.blocked.length === 1 &&
          record.blocked[0]?.[0] === 'stopped by SFW mode' &&
          record.blocked[0]?.[1] === 'step' &&
          record.previews === 2 &&
          record.hiddenPreviews === 1 &&
          record.failed.length === 0 &&
          record.cancelled === 0,
        `blocked=${JSON.stringify(record.blocked)}, previews=${record.previews}, hidden=${record.hiddenPreviews}, failed=${record.failed.length}, cancelled=${record.cancelled}`,
        'one blocked, 2 previews of which 1 hidden, no failure, no cancel',
      )
    }

    // Non-terminal close → stream_closed.
    {
      const { restore: restoreFetch } = stubJobsFetch(() => jsonResponse(200, { job_id: 'j4' }))
      const { cb, record } = recordCallbacks()
      submitJob(generateArgs(), cb)
      await flush()
      const ws = FakeWebSocket.instances.at(-1)
      ws?.serverOpen()
      ws?.serverClose()
      await flush()
      restoreFetch()
      const err = record.failed[0] as BackendError | undefined
      check(
        'close before a terminal event → stream_closed',
        err instanceof Error && (err as BackendError).code === 'stream_closed',
        err instanceof Error ? (err as BackendError).code : 'no error',
        'stream_closed',
      )
    }

    // Submit failure (409 envelope) → onFailed with the typed code.
    {
      const { restore: restoreFetch } = stubJobsFetch(() =>
        jsonResponse(409, {
          error: { code: 'job_active', message: 'a job is running' },
        }),
      )
      const { cb, record } = recordCallbacks()
      submitJob(generateArgs(), cb)
      await flush()
      restoreFetch()
      const err = record.failed[0] as BackendError | undefined
      check(
        'submit 409 envelope → typed job_active failure',
        err instanceof Error && (err as BackendError).code === 'job_active',
        err instanceof Error ? (err as BackendError).code : 'no error',
        'job_active',
      )
    }
  } finally {
    decode.restore()
    restoreWs()
  }
  return results
}

async function modeParamsFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const restoreWs = stubWebSocket()
  const decode = stubCreateImageBitmap()
  const { submitted, restore: restoreFetch } = stubJobsFetch(() =>
    jsonResponse(200, { job_id: 'j5' }),
  )
  try {
    const redraw = recordCallbacks()
    submitJob(
      {
        mode: 'redraw',
        model: 'm',
        prompt: 'p',
        seed: 1,
        schedule: { ...SCHEDULE },
        extract: extractBlob(),
        feather: 30,
        startSigma: 2,
        autoColor: false,
      },
      redraw.cb,
    )
    await flush()

    const redrawForm = submitted.at(0)?.form ?? new FormData()
    const redrawParams = JSON.parse(String(redrawForm.get('params'))) as Record<string, unknown>
    check(
      'redraw carries extract only, with feather + start_sigma',
      redrawForm.has('extract_png') &&
        !redrawForm.has('mask_png') &&
        redrawParams['mode'] === 'redraw' &&
        redrawParams['feather'] === 30 &&
        redrawParams['start_sigma'] === 2 &&
        redrawParams['auto_color'] === false &&
        !('width' in redrawParams) &&
        !('height' in redrawParams),
      JSON.stringify(redrawParams),
      'feather/start_sigma/auto_color present, no dims',
    )
    check(
      'redraw without a ControlNet leaves the field out',
      !('controlnet' in redrawParams),
      JSON.stringify(redrawParams),
      'no controlnet',
    )

    submitJob(
      {
        mode: 'redraw',
        model: 'm',
        prompt: 'p',
        seed: 1,
        schedule: { ...SCHEDULE },
        extract: extractBlob(),
        autoColor: true,
        controlnet: { strength: 0.6, endAt: 0.25 },
      },
      recordCallbacks().cb,
    )
    await flush()
    const held = JSON.parse(String(submitted.at(-1)?.form?.get('params'))) as Record<
      string,
      unknown
    >
    const field = JSON.stringify(held['controlnet'])
    const expectedField = JSON.stringify({ type: 'tile', strength: 0.6, end_at: 0.25 })
    check('redraw sends its ControlNet', field === expectedField, field, expectedField)
  } finally {
    restoreFetch()
    decode.restore()
    restoreWs()
  }
  return results
}

export async function runJobsSelfCheck(): Promise<CheckResult[]> {
  const results = [
    ...(await submitHappyPathFixtures()),
    ...(await cancelFixtures()),
    ...(await failureFixtures()),
    ...(await modeParamsFixtures()),
  ]
  logResults('jobs', results)
  return results
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} fixtures pass`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}
