// src/testgfx/types.ts
//
// Types for the fixture-based redraw test harness. A CaseDefinition
// is a small typed module referencing a committed CDPJ fixture
// (web/test-gfx/fixtures/*.webp, saved via ⌘S) plus a redraw
// invocation against one of the fixture's sprites; the in-page harness
// (harness.ts) loads the fixture through the real project-load path, drives
// the real store submit functions, and returns a RunResult — the composed
// grid PNG plus every individual PNG (base64, so the values survive a
// Playwright `page.evaluate` round-trip) and a JSON-serializable RunMeta.

import type { GenerationParams, RedrawVariant, SpriteId, SpriteMargins } from '@/types/canvas'

/**
 * How the case addresses its target sprite inside the fixture. `id` is the
 * internal SpriteId (always unique); `name` is the user-editable sprites-panel
 * name and must be unique within the fixture when used. At least one must be
 * set; when both are set they must resolve to the same sprite.
 */
export interface CaseTarget {
  name?: string
  id?: string
}

export interface CaseDefinition {
  /** Unique; artifact folder name and Playwright `--grep` filter. */
  name: string
  /** Filename under web/test-gfx/fixtures/ (no directory part). */
  fixture: string
  op: 'redraw'
  /**
   * The redraw variant (@doc docs/frontend/redraw-modes.md); omitted means
   * Refine. Replace and Blend build their crop and mask from the target's
   * alpha mask and add the pixel contract to the run; Expand builds its
   * extract and mask from the frame in `expand` and measures the contract
   * over the kept window.
   */
  variant?: RedrawVariant
  /** Expand only (required there): the frame past each side of the target's rect, in its pixels; negative sides crop. */
  expand?: SpriteMargins
  target: CaseTarget
  /** Prompt, params, and a pinned seed (seedMode 'fixed' — mandatory). */
  params: GenerationParams
}

/**
 * The Replace and Blend pixel contract, measured on the result against the
 * extract it was drawn from, in 0–255 channel units: where the change mask
 * is 0 the result must equal the extract, and where it is fully set the
 * picture must have been drawn anew.
 */
export interface ReplaceContract {
  /** Pixels whose change-mask value is 0. */
  keptPixels: number
  /** Largest RGB difference over the kept pixels. */
  keptMaxDiff: number
  /** Pixels whose change-mask value is fully set. */
  drawnPixels: number
  /** Mean RGB difference over the drawn pixels. */
  drawnMeanDiff: number
}

/**
 * The Expand result measured over the kept window: the new area must not
 * continue as a dark strip, and the result must cover the whole frame.
 */
export interface ExpandMeasure {
  /** Window pixels whose change-mask value is fully set (the new area). */
  newAreaPixels: number
  /** Share (0–1) of the new area whose brightest channel is near black. */
  nearBlackShare: number
  /** Window pixels wholly inside the frame (the cleared edge fraction left out). */
  framePixels: number
  /** Of those, the pixels the result does not cover fully opaque. */
  frameNonOpaquePixels: number
}

/** One row of the "available sprites" listing the harness prints when a
 *  target doesn't resolve, and recorded per run in the manifest. */
export interface SpriteSummary {
  id: SpriteId
  name: string | null
  /** Generation provenance mode or 'source' for
   *  hand-painted / imported sprites. */
  kind: string
  width: number
  height: number
}

export type CompletionStatus = 'completed' | 'failed' | 'timeout'

export interface RunTiming {
  startedAt: number
  /** When the store submit call resolved (POST not yet answered). */
  submittedAt: number
  finishedAt: number
}

/** JSON-serializable run description — the ground truth for manifest.json. */
export interface RunMeta {
  case: string
  fixture: string
  op: 'redraw'
  variant: RedrawVariant
  target: { id: SpriteId; name: string | null }
  prompt: string
  /** The resolved seed the store actually submitted (prefs.lastGenerationParams). */
  seed: number
  seedMode: string
  spritesBefore: SpriteSummary[]
  /** Wire-image dims (the size contract's extract dims). */
  extractDims: { width: number; height: number } | null
  /** The sprite that holds the generation result (the new stacked
   *  sprite). Null on failure/timeout. */
  resultSpriteId: SpriteId | null
  resultDims: { width: number; height: number } | null
  completion: CompletionStatus
  /** Replace and Blend only, when the job completed; null otherwise. */
  contract: ReplaceContract | null
  /** Expand only, when the job completed; null otherwise. */
  expand: ExpandMeasure | null
  /** Failure message (error toast) or null. */
  error: string | null
  timing: RunTiming
}

export interface RunResult {
  /** base64 PNG of the composed grid (grid.png). */
  gridPng: string
  /** base64 PNGs keyed by artifact filename: before-base.png, extract.png,
   *  after-base.png, result-target.png, and mask.png for Replace and Blend. */
  files: Record<string, string>
  meta: RunMeta
}
