// application/generationModes.ts
//
// What each Generation Panel mode means, in one place: which redraw a
// submit or the redraw hotkey runs, which fields the panel shows, the
// labels of a running job, and the mode a result's provenance restores.
// Pure: no store access, so the panel, the hotkey registry and the job
// runtime agree by construction (@doc docs/frontend/panels.md#generation-panel).

import type { GenerationPanelMode } from '@/composables/useUiPrefs'
import type { RefineControlnet } from '@/backend/jobs'
import { MAX_RETAIN_PERCENT, MIN_RETAIN_PERCENT, redrawSchedule } from '@/backend/quality'
import {
  DEFAULT_HOLD_LAYOUT_PERCENT,
  DEFAULT_RETAIN_PERCENT,
  type GenerationJob,
  type GenerationParams,
  type GenerationProvenance,
  type RedrawVariant,
} from '@/types/canvas'

/** The user-visible name of each redraw, as the mode switch shows it. */
export const REDRAW_VARIANT_LABEL: Readonly<Record<RedrawVariant, string>> = {
  refine: 'Refine',
  replace: 'Replace',
  blend: 'Blend',
  expand: 'Expand',
}

/** The redraw a mode runs: the mode itself, or Refine when Generate is selected. */
export function redrawVariantForMode(mode: GenerationPanelMode): RedrawVariant {
  return mode === 'generate' ? 'refine' : mode
}

/** Which of the mode-specific fields the panel shows. */
export interface GenerationPanelFields {
  /** Retain %. */
  retain: boolean
  /** Padding %. */
  padding: boolean
  /** The change mask's band controls (single selection only). */
  band: boolean
  /** The Auto-color switch. */
  autoColor: boolean
}

/**
 * Refine shows its own fields (Retain, Hold layout, Padding, the band,
 * Auto-color);
 * Generate, Replace, Blend and Expand show none of them: Replace, Blend
 * and Expand run a fixed recipe, so effort, seed and prompt are all they
 * take.
 */
export function generationPanelFields(mode: GenerationPanelMode): GenerationPanelFields {
  const refine = mode === 'refine'
  return { retain: refine, padding: refine, band: refine, autoColor: refine }
}

/** Bounds of Retain while the layout is held, in %. */
export const MIN_HOLD_LAYOUT_PERCENT = 30
export const MAX_HOLD_LAYOUT_PERCENT = 100
/** The start every Refine that holds the layout uses, as a Retain %. */
const HOLD_LAYOUT_START_RETAIN_PERCENT = 30
/** The ControlNet's strength while the layout is held. */
const HOLD_LAYOUT_STRENGTH = 0.5

const clampPercent = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round(value)))

/** What a Refine's params resolve to. */
interface RefineSettings extends ReturnType<typeof redrawSchedule> {
  /** Share of the source's signal kept at the denoise start, in %. */
  retainPercent: number
  /** Retain while the layout is held; undefined without the ControlNet. */
  holdLayoutPercent?: number
  controlnet?: RefineControlnet
}

/**
 * Resolves Retain and effort. Without Hold layout, Retain sets the start.
 * With it, the start is fixed and Retain sets the share of the steps the
 * ControlNet runs in
 * (@doc docs/frontend/redraw-modes.md#hold-layout).
 */
export function resolveRefine(params: GenerationParams): RefineSettings {
  if (params.holdLayout) {
    const holdLayoutPercent = clampPercent(
      params.holdLayoutPercent ?? DEFAULT_HOLD_LAYOUT_PERCENT,
      MIN_HOLD_LAYOUT_PERCENT,
      MAX_HOLD_LAYOUT_PERCENT,
    )
    return {
      ...redrawSchedule(HOLD_LAYOUT_START_RETAIN_PERCENT, params.effort),
      retainPercent: HOLD_LAYOUT_START_RETAIN_PERCENT,
      holdLayoutPercent,
      controlnet: { strength: HOLD_LAYOUT_STRENGTH, endAt: holdLayoutPercent / 100 },
    }
  }
  const retainPercent = clampPercent(
    params.retainPercent ?? DEFAULT_RETAIN_PERCENT,
    MIN_RETAIN_PERCENT,
    MAX_RETAIN_PERCENT,
  )
  return { ...redrawSchedule(retainPercent, params.effort), retainPercent }
}

/** The Retain settings a selected result brings back into the panel. */
export function restoredRetain(
  provenance: GenerationProvenance,
  current: GenerationParams,
): Pick<GenerationParams, 'retainPercent' | 'holdLayout' | 'holdLayoutPercent'> {
  const { retainPercent, holdLayout, holdLayoutPercent } = current
  if (provenance.holdLayoutPercent !== undefined) {
    // Its `retainPercent` is the fixed start, not a value the user chose.
    return { retainPercent, holdLayout: true, holdLayoutPercent: provenance.holdLayoutPercent }
  }
  // Text-to-image, Replace, Blend and Expand keep the current values.
  if (provenance.retainPercent === undefined) {
    return { retainPercent, holdLayout, holdLayoutPercent }
  }
  return { retainPercent: provenance.retainPercent, holdLayout: false, holdLayoutPercent }
}

/** Whether a run of this mode needs the ControlNet's download. */
export function needsControlnet(mode: GenerationPanelMode, params: GenerationParams): boolean {
  return mode === 'refine' ? params.holdLayout === true : mode !== 'generate'
}

/** The submit button's label while a job of `mode` runs. */
export function busyLabel(mode: GenerationPanelMode): string {
  switch (mode) {
    case 'generate':
      return 'Generating…'
    case 'refine':
      return 'Refining…'
    case 'replace':
      return 'Replacing…'
    case 'blend':
      return 'Blending…'
    case 'expand':
      return 'Expanding…'
  }
}

/** The submit button's label while `job` runs: named by the job, not by the panel's current mode. */
export function busyLabelForJob(job: GenerationJob): string {
  return busyLabel(job.mode === 'redraw' ? (job.variant ?? 'refine') : 'generate')
}

/** The denoise steps a running job has finished. */
export interface GenerationProgress {
  step: number
  total: number
}

/** What the on-canvas progress indicator shows. */
export interface ProgressView {
  label: string
  /** "3 / 8" while drawing, else ''. */
  steps: string
  /** Filled share of the bar, 0 to 1; null while nothing can be measured yet. */
  fraction: number | null
}

/**
 * The indicator's three phases: preparing (models and inputs, not
 * measurable) until the first step is done, one part of the bar per step,
 * then finishing. The bar keeps one part back for finishing, so it is never
 * full while work remains.
 */
export function progressView(
  job: GenerationJob,
  progress: GenerationProgress | null,
): ProgressView {
  if (progress === null || progress.total <= 0) {
    return { label: 'Preparing…', steps: '', fraction: null }
  }
  const { step, total } = progress
  const fraction = step / (total + 1)
  if (step >= total) return { label: 'Finishing…', steps: '', fraction }
  return { label: busyLabelForJob(job), steps: `${step} / ${total}`, fraction }
}

/** The name a finished or cancelled job's notice uses: "Generation", or the redraw's name. */
export function jobActivityLabel(variant: RedrawVariant | null): string {
  return variant === null ? 'Generation' : REDRAW_VARIANT_LABEL[variant]
}

/**
 * The mode a generated sprite's provenance restores: Generate for
 * text-to-image, else its redraw (a redraw without a variant is Refine).
 */
export function panelModeForProvenance(provenance: GenerationProvenance): GenerationPanelMode {
  if (provenance.mode !== 'redraw') return 'generate'
  return provenance.variant ?? 'refine'
}
