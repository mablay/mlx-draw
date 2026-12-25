// backend/asr.ts
//
// Stateless client for the backend's ASR route (`POST /transcribe`,
// Qwen3-ASR-on-MLX). Posts a base64/data-URL WAV of the mic recording — the
// 16 kHz mono 16-bit PCM contract produced by useVoiceRecorder — and returns
// the transcript string. Language is omitted; the backend auto-detects.
// Transport only — no Vue reactivity; the caller (GenerationPanel via
// useVoiceRecorder) owns recording, toasts, and UI state.
//
// The backend answers `{ "text": "<string>" }`; zod validates that envelope
// and strips unknown keys (non-strict on purpose). Every failure mode —
// network error, typed error envelope (422 `invalid_params` on malformed
// audio, 503 `asr_unavailable` on load/transcribe failure), non-JSON body,
// schema mismatch, the 60 s abort — surfaces as a thrown BackendError so the
// caller funnels them into one toast.

import { z } from 'zod'

import { BackendError, fetchJson } from '@/backend/base'

const responseSchema = z.object({ text: z.string().min(1) })

export async function transcribeAudio(audio: string): Promise<string> {
  const data = await fetchJson<unknown>('/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio }),
    signal: AbortSignal.timeout(60_000),
  })
  let text: string
  try {
    text = responseSchema.parse(data).text
  } catch (err) {
    throw new BackendError('schema', 'transcribe response failed validation', {
      issues: err instanceof z.ZodError ? err.issues : [],
    })
  }
  return text
}
