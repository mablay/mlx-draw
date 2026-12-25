// application/generationModes.ts
//
// What each Generation Panel mode means, in one place: which redraw a
// submit or the redraw hotkey runs, which fields the panel shows, the
// labels of a running job, and the mode a result's provenance restores.
// Pure: no store access, so the panel, the hotkey registry and the job
// runtime agree by construction (@doc docs/frontend/panels.md#generation-panel).

import type { GenerationPanelMode } from '@/composables/useUiPrefs'
import type { GenerationJob, GenerationProvenance, RedrawVariant } from '@/types/canvas'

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
 * Refine shows its own fields (Retain, Padding, the band, Auto-color);
 * Generate, Replace, Blend and Expand show none of them: Replace, Blend
 * and Expand run a fixed recipe, so effort, seed and prompt are all they
 * take.
 */
export function generationPanelFields(mode: GenerationPanelMode): GenerationPanelFields {
  const refine = mode === 'refine'
  return { retain: refine, padding: refine, band: refine, autoColor: refine }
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
