// backend/quality.ts
//
// The schedule params sent with `POST /jobs`. The backend takes the full
// sampler/schedule parameter set on the wire (no preset table there), so
// this is the client's single source of the one tuned schedule:
// exponential@8 with the tuned end_timestep=20.
//
// Redraw adds a start point (@doc docs/backend/generation.md#redraw-start-point-and-effort):
// Retain % is the share of the source signal that survives the initial
// noising, `1/√(1+σ²)`, so the start sigma is `√((100/retain)² − 1)`.
// Effort is the step count from that start down to the floor; left on
// auto it is the step count the fixed 8-step schedule has left at that
// start point.
//
// The backend is SDXL-only and generation requires the DMD2 LoRA (always
// `{asset_id: 'dmd2', strength: 1}` — resolved by the backend); no
// model/sampler/scheduler/LoRA legs exist here.

type ScheduleKind = 'normal' | 'exponential'

export interface ScheduleParams {
  kind: ScheduleKind
  steps: number
  timestep_offset: number
  slope: number
}

export const schedule: ScheduleParams = {
  kind: 'exponential',
  steps: 8,
  timestep_offset: 20,
  slope: 1,
}

/** SDXL sigma at t=999 — the full-denoise start. */
const SIGMA_MAX = 14.614641229333639
/** SDXL sigma at the schedule's floor (t=20) — the last model call. */
const SIGMA_END = 0.137990721558356

/** Redraw Retain % bounds; 99 keeps the start sigma above the floor. */
export const MIN_RETAIN_PERCENT = 0
export const MAX_RETAIN_PERCENT = 99
/** Redraw Effort (step count) bounds — the backend accepts 1–20 steps. */
export const MIN_EFFORT = 1
export const MAX_EFFORT = 20

/** Start sigma for a Retain %, capped at the full-denoise sigma. */
export function startSigmaForRetain(retainPercent: number): number {
  const retain = Math.min(MAX_RETAIN_PERCENT, Math.max(MIN_RETAIN_PERCENT, retainPercent))
  if (retain <= 0) return SIGMA_MAX
  return Math.min(SIGMA_MAX, Math.sqrt((100 / retain) ** 2 - 1))
}

/**
 * Auto effort: the number of the fixed schedule's log-even steps that lie
 * at or below the start sigma — the step count the fixed schedule would
 * have run from that point.
 */
export function autoEffort(retainPercent: number): number {
  const sigma = startSigmaForRetain(retainPercent)
  const span = schedule.steps - 1
  const position = (span * Math.log(sigma / SIGMA_END)) / Math.log(SIGMA_MAX / SIGMA_END)
  return Math.min(schedule.steps, Math.max(1, Math.round(position) + 1))
}

/** Clamps a user effort to its bounds; undefined stays auto. */
export function clampEffort(effort: number | undefined): number | undefined {
  if (effort === undefined || !Number.isFinite(effort)) return undefined
  return Math.min(MAX_EFFORT, Math.max(MIN_EFFORT, Math.round(effort)))
}

/** Resolved redraw schedule: the effort-sized schedule plus its start sigma. */
export function redrawSchedule(
  retainPercent: number,
  effort: number | undefined,
): { schedule: ScheduleParams; startSigma: number; effort: number } {
  const steps = clampEffort(effort) ?? autoEffort(retainPercent)
  return {
    schedule: { ...schedule, steps },
    startSigma: startSigmaForRetain(retainPercent),
    effort: steps,
  }
}
