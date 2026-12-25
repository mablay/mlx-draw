// backend/segment.ts
//
// Stateless client for the backend's entity-mask segmentation route
// (`POST /segment`, SAM 2.1 small on MLX). Posts the same multipart shape
// the job submission uses — a `params` JSON string with the FULL prompt set
// (points normalized to the uploaded image, each with SAM's label: 1 =
// include, 0 = exclude) plus the `image` PNG blob of the scope raster — and
// answers synchronously with the soft mask (data-URL grayscale PNG at the
// image's full resolution), the crop box the cut-out sprite is built from,
// and the binary coverage ratio. A one-point set answers every candidate
// mask SAM proposes (small → large by coverage, each with its predicted IoU)
// plus the index of the backend's default pick; the top-level fields repeat
// the default candidate. A multi-point set answers a single candidate. Every call re-applies the whole prompt set;
// there is no session state. `firstCandidate` names the candidate the user
// chose for the FIRST point; the backend replays the later points on top of
// that candidate's mask, so the chosen size carries forward. `matte` asks the
// backend to answer the chosen candidate with real alpha (hair, translucency)
// instead of the binary mask with a short ramp.
//
// Transport only — no Vue reactivity; the caller (the magic-mask session)
// owns busy state, prompts, and sprite creation. The response envelope is
// zod-validated (non-strict on purpose); every failure mode — network error,
// typed error envelope (422 `invalid_params`, 503 `segmentation_unavailable`),
// non-JSON body, schema mismatch, the 30 s abort — surfaces as a thrown
// BackendError so the caller funnels them into one error path.

import { z } from 'zod'

import { BackendError, fetchJson } from '@/backend/base'

export interface SegmentPoint {
  /** Normalized to the uploaded image: 0 = left/top edge, < 1 = inside. */
  x: number
  y: number
  /** SAM's label convention: 1 = include, 0 = exclude. */
  label: 0 | 1
}

export interface CropBox {
  x: number
  y: number
  width: number
  height: number
}

interface SegmentCandidate {
  coverage: number
  /** The decoder's predicted IoU. */
  score: number
  crop: CropBox
  /** data-URL PNG of the soft mask, grayscale luminance, at the image's resolution. */
  maskPng: string
}

export interface SegmentResult {
  width: number
  height: number
  /** The default candidate's fields. */
  coverage: number
  crop: CropBox
  maskPng: string
  /** Every candidate, small → large by coverage. */
  candidates: SegmentCandidate[]
  /** Index of the default candidate. */
  chosen: number
}

const cropSchema = z.object({
  x: z.number().int().min(0),
  y: z.number().int().min(0),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
})

const candidateSchema = z.object({
  coverage: z.number().min(0).max(1),
  score: z.number(),
  crop: cropSchema,
  mask_png: z.string().min(1),
})

const responseSchema = z.object({
  width: z.number().int().min(1),
  height: z.number().int().min(1),
  coverage: z.number().min(0).max(1),
  crop: cropSchema,
  mask_png: z.string().min(1),
  candidates: z.array(candidateSchema).min(1),
  chosen: z.number().int().min(0),
})

export async function segmentEntity(
  image: Blob,
  points: SegmentPoint[],
  options: {
    signal?: AbortSignal
    firstCandidate?: number | undefined
    /** Ask for real alpha on the chosen candidate (soft matte); the backend falls back to the binary mask. */
    matte?: boolean
  } = {},
): Promise<SegmentResult> {
  const form = new FormData()
  const params: { points: SegmentPoint[]; first_candidate?: number; matte?: boolean } = { points }
  if (options.firstCandidate !== undefined) params.first_candidate = options.firstCandidate
  if (options.matte) params.matte = true
  form.append('params', JSON.stringify(params))
  form.append('image', image, 'content.png')
  // The caller's signal (session supersede/cancel) aborts alongside the
  // fixed 30 s transport timeout.
  const timeout = AbortSignal.timeout(30_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  const data = await fetchJson<unknown>('/segment', {
    method: 'POST',
    body: form,
    signal,
  })
  let parsed: z.infer<typeof responseSchema>
  try {
    parsed = responseSchema.parse(data)
  } catch (err) {
    throw new BackendError('schema', 'segment response failed validation', {
      issues: err instanceof z.ZodError ? err.issues : [],
    })
  }
  if (parsed.chosen >= parsed.candidates.length) {
    throw new BackendError('schema', 'segment response chose a missing candidate', {
      issues: [],
    })
  }
  return {
    width: parsed.width,
    height: parsed.height,
    coverage: parsed.coverage,
    crop: parsed.crop,
    maskPng: parsed.mask_png,
    candidates: parsed.candidates.map((c) => ({
      coverage: c.coverage,
      score: c.score,
      crop: c.crop,
      maskPng: c.mask_png,
    })),
    chosen: parsed.chosen,
  }
}
