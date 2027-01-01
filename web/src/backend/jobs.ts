// backend/jobs.ts
//
// The job transport: `POST /jobs` submit + `WS /jobs/{id}/stream` drain.
// `submitJob(args, cb)` builds the strict multipart body (the `params` JSON
// string — `JobParams` is `extra='forbid'`, so nothing stale may ride along —
// plus the extract PNG blob), then demultiplexes the stream:
//
// - text events: `progress`, `done` (metadata, immediately followed by the
//   final binary frame), `error`, `cancelled`, `blocked` (SFW mode stopped
//   the job; a typed terminal event distinct from `cancelled`)
// - binary frames: a 1-byte kind — 0x00 preview JPEG, 0x01 final PNG,
//   0x02 preview JPEG hidden (blurred) by SFW screening —
//   decoded to an ImageBitmap before the callback fires
//
// Cancel is a client message `{"cancel": true}`; the backend acknowledges at
// the step boundary with a `cancelled` event. A WS close before any terminal
// event surfaces as a typed `stream_closed` failure.

import { BackendError, backendWsBaseUrl, fetchJson } from './base'
import type { ScheduleParams } from './quality'

export interface JobDoneMeta {
  token_counts: TokenCounts
  step_seconds: number[]
  encode_cache?: 'hit' | 'miss'
  preservation?: {
    preserved_max_abs_diff: number
    masked_mean_abs_diff: number
  }
}

/** The ControlNet that holds a Refine's layout (@doc docs/backend/refine-controlnet.md). */
export interface RefineControlnet {
  /** 0 to 1.5, exclusive of 0. */
  strength: number
  /** Share of the steps it runs in, from the first one on: up to 1, exclusive of 0. */
  endAt: number
}

export type SubmitJobArgs =
  | {
      mode: 'generate'
      model: string
      prompt: string
      negative?: string
      seed: number
      schedule: ScheduleParams
      width: number
      height: number
      /** Screen the job with the NSFW detector (SFW mode). */
      sfw?: boolean
    }
  | {
      mode: 'redraw'
      model: string
      prompt: string
      negative?: string
      seed: number
      schedule: ScheduleParams
      extract: Blob
      /** Change mask PNG at the extract's dims (alpha = how much each pixel
       *  may change), padding already applied; excludes `feather`. */
      mask?: Blob
      /** Feathered-edge width in px of the full-rect default mask; optional
       *  for redraw, never with `mask`. */
      feather?: number
      /** Redraw start point: the schedule's first sigma (≥ sigma_max = full denoise). */
      startSigma?: number
      /** Restore the source's light and colour after the decode; always sent. */
      autoColor: boolean
      /** Hold the source's layout; without it the job never needs the ControlNet. */
      controlnet?: RefineControlnet | undefined
      /** Screen the source, previews and result with the NSFW detector (SFW mode). */
      sfw?: boolean
    }
  | {
      /** A Replace or Blend redraw: the backend's replace variant
       *  (@doc docs/backend/replace.md#request). Its recipe is fixed, so the
       *  args have no feather, start sigma or auto-colour to send. */
      mode: 'replace'
      model: string
      prompt: string
      negative?: string
      seed: number
      /** The full fixed schedule: Replace starts from pure noise. */
      schedule: ScheduleParams
      extract: Blob
      /** Change mask PNG at the extract's dims, always uploaded: every pixel
       *  above 0 is drawn anew, its value is the paste weight. */
      mask: Blob
      /** Strip PNG at the extract's dims: kept picture beside the area that
       *  joins the redraw late (@doc docs/backend/replace.md#the-strip). */
      strip?: Blob
      /** Screen the source, previews and result with the NSFW detector (SFW mode). */
      sfw?: boolean
    }

interface TokenRoleCounts {
  clip_l: number
  clip_bigg: number
}

interface TokenCounts {
  prompt: TokenRoleCounts
  negative: TokenRoleCounts
}

export interface JobCallbacks {
  /** `hidden`: the backend blurred this preview (SFW screening). */
  onPreviewFrame(bitmap: ImageBitmap, hidden: boolean): void
  onProgress(step: number, total: number): void
  onComplete(bitmap: ImageBitmap, meta: JobDoneMeta): void
  onCancelled(): void
  /** SFW mode stopped the job: nothing is delivered. */
  onBlocked(message: string, stage: string): void
  onFailed(err: unknown): void
}

export interface JobHandle {
  cancel(): void
}

export const KIND_PREVIEW = 0x00
const KIND_FINAL = 0x01
export const KIND_PREVIEW_HIDDEN = 0x02
export const WS_STATE_OPEN = 1

/**
 * Generation requires DMD2; the backend auto-resolves the file by asset id.
 * No user control (deferred).
 */
const DMD2_LORA = { asset_id: 'dmd2', strength: 1 } as const

/**
 * Preview cadence the app submits: every 1-based step below the final step
 * (the final step is the done frame, never previewed).
 */
function previewSteps(totalSteps: number): number[] {
  return Array.from({ length: Math.max(0, totalSteps - 1) }, (_, i) => i + 1)
}

export function buildParams(args: SubmitJobArgs): Record<string, unknown> {
  const base = {
    mode: args.mode === 'replace' ? 'redraw' : args.mode,
    model: args.model,
    prompt: args.prompt,
    negative: args.negative ?? '',
    seed: args.seed,
    schedule: args.schedule,
    lora: DMD2_LORA,
    preview: { at: previewSteps(args.schedule.steps) },
    ...(args.sfw === true ? { sfw: true } : {}),
  }
  if (args.mode === 'generate') {
    return { ...base, width: args.width, height: args.height }
  }
  if (args.mode === 'replace') return { ...base, variant: 'replace' }
  return {
    ...base,
    ...(args.feather !== undefined ? { feather: args.feather } : {}),
    ...(args.startSigma !== undefined ? { start_sigma: args.startSigma } : {}),
    auto_color: args.autoColor,
    ...(args.controlnet
      ? {
          controlnet: {
            type: 'tile',
            strength: args.controlnet.strength,
            end_at: args.controlnet.endAt,
          },
        }
      : {}),
  }
}

/** Decodes an image frame; null when the blob won't decode (frame dropped). */
export async function decodeFrame(data: ArrayBuffer, mime: string): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(new Blob([data.slice(1)], { type: mime }))
  } catch {
    return null
  }
}

interface StreamEvent {
  type: 'progress' | 'done' | 'error' | 'cancelled' | 'blocked'
  stage?: string
  step?: number
  total_steps?: number
  token_counts?: TokenCounts
  step_seconds?: number[]
  encode_cache?: string
  preservation?: {
    preserved_max_abs_diff: number
    masked_mean_abs_diff: number
  }
  code?: string
  message?: string
}

/**
 * Mutable per-job state shared between the submit promise and the cancel
 * handle: the live socket, whether a cancel was requested/sent, whether a
 * terminal callback already ran, and the `done` metadata awaiting the final
 * frame.
 */
interface JobRuntime {
  ws: WebSocket | null
  cancelRequested: boolean
  cancelSent: boolean
  finished: boolean
  meta?: JobDoneMeta
}

function finishJob(runtime: JobRuntime): void {
  runtime.finished = true
  runtime.ws = null
}

function sendCancelMessage(runtime: JobRuntime): void {
  if (runtime.finished || runtime.cancelSent) return
  runtime.cancelSent = true
  runtime.ws?.send('{"cancel": true}')
}

/**
 * A browser WS rejects send() while CONNECTING — an early cancel request is
 * flagged and flushed by the onopen handler; after open it goes out now.
 */
function requestCancel(runtime: JobRuntime): void {
  runtime.cancelRequested = true
  if (runtime.ws?.readyState === WS_STATE_OPEN) {
    sendCancelMessage(runtime)
  }
}

function parseMeta(event: StreamEvent): JobDoneMeta {
  const zero: TokenRoleCounts = { clip_l: 0, clip_bigg: 0 }
  return {
    token_counts: event.token_counts ?? { prompt: zero, negative: zero },
    step_seconds: event.step_seconds ?? [],
    ...(event.encode_cache === 'hit' || event.encode_cache === 'miss'
      ? { encode_cache: event.encode_cache }
      : {}),
    ...(event.preservation ? { preservation: event.preservation } : {}),
  }
}

function streamJob(jobId: string, cb: JobCallbacks, runtime: JobRuntime): void {
  const ws = new WebSocket(`${backendWsBaseUrl()}/jobs/${encodeURIComponent(jobId)}/stream`)
  runtime.ws = ws
  ws.binaryType = 'arraybuffer'

  ws.onopen = () => {
    if (runtime.cancelRequested) sendCancelMessage(runtime)
  }
  ws.onmessage = (event: MessageEvent) => {
    if (typeof event.data === 'string') {
      handleTextEvent(event.data)
    } else {
      void handleBinaryFrame(event.data as ArrayBuffer)
    }
  }
  ws.onclose = () => {
    if (!runtime.finished) {
      finishJob(runtime)
      cb.onFailed(new BackendError('stream_closed', 'job stream closed before a terminal event'))
    }
  }

  function handleTextEvent(raw: string): void {
    let event: StreamEvent
    try {
      event = JSON.parse(raw) as StreamEvent
    } catch {
      return // ignore non-JSON chatter
    }
    switch (event.type) {
      case 'progress': {
        cb.onProgress(event.step ?? 0, event.total_steps ?? 0)
        return
      }
      case 'done': {
        runtime.meta = parseMeta(event)
        return
      }
      case 'error': {
        finishJob(runtime)
        cb.onFailed(new BackendError(event.code ?? 'http', event.message ?? 'job failed'))
        return
      }
      case 'cancelled': {
        finishJob(runtime)
        cb.onCancelled()
        return
      }
      case 'blocked': {
        finishJob(runtime)
        cb.onBlocked(event.message ?? 'Stopped by SFW mode', event.stage ?? '')
        return
      }
      default:
        return
    }
  }

  async function handleBinaryFrame(data: ArrayBuffer): Promise<void> {
    const kind = new Uint8Array(data.slice(0, 1))[0]
    if (kind === KIND_PREVIEW || kind === KIND_PREVIEW_HIDDEN) {
      const bitmap = await decodeFrame(data, 'image/jpeg')
      if (bitmap) cb.onPreviewFrame(bitmap, kind === KIND_PREVIEW_HIDDEN)
      return
    }
    if (kind === KIND_FINAL) {
      finishJob(runtime)
      const { meta } = runtime
      const bitmap = await decodeFrame(data, 'image/png')
      if (!bitmap || !meta) {
        cb.onFailed(new BackendError('http', 'failed to decode the final image frame'))
        return
      }
      cb.onComplete(bitmap, meta)
      return
    }
    // Unknown kind byte — ignore.
  }
}

export function submitJob(args: SubmitJobArgs, cb: JobCallbacks): JobHandle {
  const runtime: JobRuntime = {
    ws: null,
    cancelRequested: false,
    cancelSent: false,
    finished: false,
  }

  const handle: JobHandle = {
    cancel() {
      requestCancel(runtime)
    },
  }

  void (async () => {
    try {
      const form = new FormData()
      form.append('params', JSON.stringify(buildParams(args)))
      if (args.mode !== 'generate') {
        form.append('extract_png', args.extract, 'extract.png')
        if (args.mask) form.append('mask_png', args.mask, 'mask.png')
        if (args.mode === 'replace' && args.strip) {
          form.append('strip_png', args.strip, 'strip.png')
        }
      }
      const { job_id } = await fetchJson<{ job_id: string }>('/jobs', {
        method: 'POST',
        body: form,
      })
      streamJob(job_id, cb, runtime)
    } catch (err) {
      finishJob(runtime)
      cb.onFailed(err)
    }
  })()

  return handle
}
