// backend/livePreview.ts
//
// The live preview transport: `WS /live-preview`
// (@doc docs/backend/live-preview.md). Every message is a whole generate
// request, and the newest one replaces whatever the backend has not started
// yet. The answers are the job stream's preview frames or an error event.

import { backendWsBaseUrl } from './base'
import {
  buildParams,
  decodeFrame,
  KIND_PREVIEW,
  KIND_PREVIEW_HIDDEN,
  WS_STATE_OPEN,
  type SubmitJobArgs,
} from './jobs'

export interface LivePreviewCallbacks {
  /** `hidden`: the backend blurred this picture (SFW screening). */
  onPicture(bitmap: ImageBitmap, hidden: boolean): void
  onError(message: string): void
  /** The connection ended without `close()`. */
  onLost(): void
}

export interface LivePreviewStream {
  request(args: Extract<SubmitJobArgs, { mode: 'generate' }>): void
  /** Stop: no callback runs after this. */
  close(): void
}

export function openLivePreview(cb: LivePreviewCallbacks): LivePreviewStream {
  const ws = new WebSocket(`${backendWsBaseUrl()}/live-preview`)
  ws.binaryType = 'arraybuffer'
  let closed = false
  let waiting: string | null = null
  // Frames decode asynchronously; an older one must not replace a newer one.
  let received = 0
  let shown = 0

  ws.onopen = () => {
    if (waiting !== null) ws.send(waiting)
    waiting = null
  }
  ws.onclose = () => {
    if (!closed) cb.onLost()
    closed = true
  }
  ws.onmessage = (event: MessageEvent) => {
    if (closed) return
    if (typeof event.data === 'string') {
      const answer = JSON.parse(event.data) as { type?: string; message?: string }
      if (answer.type === 'error') cb.onError(answer.message ?? 'Live preview failed')
      return
    }
    void showFrame(event.data as ArrayBuffer, ++received)
  }

  async function showFrame(data: ArrayBuffer, order: number): Promise<void> {
    const kind = new Uint8Array(data, 0, 1)[0]
    if (kind !== KIND_PREVIEW && kind !== KIND_PREVIEW_HIDDEN) return
    const bitmap = await decodeFrame(data, 'image/jpeg')
    if (!bitmap) return
    if (closed || order < shown) {
      bitmap.close()
      return
    }
    shown = order
    cb.onPicture(bitmap, kind === KIND_PREVIEW_HIDDEN)
  }

  return {
    request(args) {
      const message = JSON.stringify(buildParams(args))
      if (ws.readyState === WS_STATE_OPEN) ws.send(message)
      else waiting = message
    },
    close() {
      closed = true
      ws.close()
    },
  }
}
