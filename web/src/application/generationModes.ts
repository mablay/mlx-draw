// application/generationModes.ts
//
// What each Generation Panel mode means, in one place: which redraw a
// submit or the redraw hotkey runs, which fields the panel shows, the
// labels of a running job, and the mode a result's provenance restores.
// Pure: no store access, so the panel, the hotkey registry and the job
// runtime agree by construction (@doc docs/frontend/panels.md#generation-panel).

import type { GenerationPanelMode } from '@/composables/useUiPrefs'
import type { RefineControlnet } from '@/backend/jobs'
import {
  DEFAULT_CONTROLNET_STRENGTH_PERCENT,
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
  /** The ControlNet's strength and duration. */
  controlnet: boolean
}

/**
 * Refine shows its own fields (Retain, Padding, the band, Auto-color, the
 * ControlNet);
 * Generate, Replace, Blend and Expand show none of them: Replace, Blend
 * and Expand run a fixed recipe, so effort, seed and prompt are all they
 * take.
 */
export function generationPanelFields(mode: GenerationPanelMode): GenerationPanelFields {
  const refine = mode === 'refine'
  return { retain: refine, padding: refine, band: refine, autoColor: refine, controlnet: refine }
}

/**
 * The ControlNet of a Refine: undefined, so that the job runs without it,
 * unless both its strength and its share of the steps are above 0.
 */
export function refineControlnet(params: GenerationParams): RefineControlnet | undefined {
  const strength = params.controlnetStrengthPercent ?? DEFAULT_CONTROLNET_STRENGTH_PERCENT
  const active = params.controlnetActivePercent ?? 0
  if (strength <= 0 || active <= 0) return undefined
  return { strength: strength / 100, endAt: active / 100 }
}

/** Whether a mode's effort runs the whole fixed schedule (blank = all its steps). */
export function runsFullSchedule(mode: GenerationPanelMode): boolean {
  return mode !== 'refine'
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
