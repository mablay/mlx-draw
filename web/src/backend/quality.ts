// backend/quality.ts
//
// The schedule params sent with `POST /jobs`. The backend takes the full
// sampler/schedule parameter set on the wire (no preset table there), so
// this is the client's single source of the one tuned schedule:
// exponential with the tuned end_timestep=20.
//
// Redraw adds a start point (@doc docs/backend/generation.md#redraw-start-point-and-effort):
// Retain % is the share of the source signal that survives the initial
// noising, `1/√(1+σ²)`, so the start sigma is `√((100/retain)² − 1)`.
// Effort is the step count from the start down to the floor, chosen by the
// user in every mode.
//
// The backend is SDXL-only and generation requires the DMD2 LoRA (always
// `{asset_id: 'dmd2', strength: 1}` — resolved by the backend); no
// model/sampler/scheduler/LoRA legs exist here.

import { DEFAULT_EFFORT } from '@/types/canvas'

type ScheduleKind = 'normal' | 'exponential'

export interface ScheduleParams {
  kind: ScheduleKind
  steps: number
  timestep_offset: number
  slope: number
}

export const schedule: Omit<ScheduleParams, 'steps'> = {
  kind: 'exponential',
  timestep_offset: 20,
  slope: 1,
}

/** SDXL sigma at t=999 — the full-denoise start. */
const SIGMA_MAX = 14.614641229333639

/** Redraw Retain % bounds; 99 keeps the start sigma above the floor. */
export const MIN_RETAIN_PERCENT = 0
export const MAX_RETAIN_PERCENT = 99
/** Effort (step count) bounds, the same as the backend accepts. */
export const MIN_EFFORT = 1
export const MAX_EFFORT = 12

/** Start sigma for a Retain %, capped at the full-denoise sigma. */
export function startSigmaForRetain(retainPercent: number): number {
  const retain = Math.min(MAX_RETAIN_PERCENT, Math.max(MIN_RETAIN_PERCENT, retainPercent))
  if (retain <= 0) return SIGMA_MAX
  return Math.min(SIGMA_MAX, Math.sqrt((100 / retain) ** 2 - 1))
}

/** The step count to run: the user's effort within its bounds, or the default. */
export function resolveEffort(effort: number | undefined): number {
  if (effort === undefined || !Number.isFinite(effort)) return DEFAULT_EFFORT
  return Math.min(MAX_EFFORT, Math.max(MIN_EFFORT, Math.round(effort)))
}

/** Resolved redraw schedule: the effort-sized schedule plus its start sigma. */
export function redrawSchedule(
  retainPercent: number,
  effort: number | undefined,
): { schedule: ScheduleParams; startSigma: number; effort: number } {
  const steps = resolveEffort(effort)
  return {
    schedule: { ...schedule, steps },
    startSigma: startSigmaForRetain(retainPercent),
    effort: steps,
  }
}
