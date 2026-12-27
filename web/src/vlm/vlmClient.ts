// vlm/vlmClient.ts
//
// Stateless client for the backend's VLM routes (`POST /describe` +
// `POST /caption`, Qwen3.5-on-MLX). Posts a base64/data-URL image plus a
// question to `/describe` and returns the answer string; posts to
// `/caption` for a caption (length "short" | "normal" | "detailed").
// Transport only — no Vue reactivity; the caller (GenerationPanel,
// useSpriteName) owns flattening, toasts, and UI state.
//
// The backend answers `{ "answer": "<string>" }` / `{ "caption": "<string>" }`;
// zod validates that envelope and strips unknown keys (non-strict on
// purpose). Every failure mode — network error, non-2xx typed error
// envelope, non-JSON body, schema mismatch, the 60s abort — surfaces as a
// thrown BackendError so the caller funnels them into one toast.
//
// `describeImageMeta` rides the same transport but requires the additive
// model identity (`model` + immutable `revision`) the backend now reports;
// consumers who need the metadata (the agent bridge's describeCapture) use
// it, the plain describe/caption callers stay untouched.

import { z } from 'zod'

import { fetchJson } from '@/backend/base'

// Asks for one dense phrase: the backend's system prompt caps every answer at
// about 45 words so the result fits the image generator's 77-token prompt.
const DESCRIBE_QUESTION =
  'Describe the drawn subject for use as an image-generation prompt. ' +
  'Name the subject, then its shape, colors, materials, style, pose and lighting ' +
  'in one dense phrase. Ignore the background.'

const queryResponseSchema = z.object({ answer: z.string().min(1) })
const captionResponseSchema = z.object({ caption: z.string().min(1) })

/** `/describe` envelope with the model identity the agent bridge requires. */
export interface DescribeMeta {
  answer: string
  /** Model id of the answering model, as reported by the backend. */
  model: string
  /** Immutable revision of the answering model, as reported by the backend. */
  revision: string
}

const describeMetaResponseSchema = z.object({
  answer: z.string().min(1),
  model: z.string().min(1),
  revision: z.string().min(1),
})

export async function describeImage(
  image: string,
  question: string = DESCRIBE_QUESTION,
  cancel?: AbortSignal,
): Promise<string> {
  const timeout = AbortSignal.timeout(60_000)
  const data = await fetchJson<unknown>('/describe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, question }),
    // The backend notices the closed request and stops the model.
    signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
  })
  return queryResponseSchema.parse(data).answer
}

/**
 * `/describe` with the model identity required. Same transport and 60 s
 * abort guard as `describeImage` (`timeoutMs` overridable for tests), but
 * a response without the additive `model`/`revision` metadata surfaces as
 * a thrown schema error — the agent bridge turns it into a structured
 * rejection.
 */
export async function describeImageMeta(
  image: string,
  question: string,
  timeoutMs: number = 60_000,
): Promise<DescribeMeta> {
  const data = await fetchJson<unknown>('/describe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, question }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  return describeMetaResponseSchema.parse(data)
}

export type CaptionLength = 'short' | 'normal' | 'detailed'

export async function captionImage(
  image: string,
  length: CaptionLength = 'short',
): Promise<string> {
  const data = await fetchJson<unknown>('/caption', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, length }),
    signal: AbortSignal.timeout(60_000),
  })
  return captionResponseSchema.parse(data).caption
}
