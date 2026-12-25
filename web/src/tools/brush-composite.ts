// tools/brush-composite.ts
//
// The one stroke-composite primitive: how a brush effect (a stroke's
// accumulated scratch, or a single dab) is applied onto the surface its
// target writes — the sprite's content for paint / erase, its alpha mask
// for reveal / hide. Both the stroke commit and the live brush preview go
// through it, so what the preview shows and what a release commits are the
// same pixel operations by construction
// (@doc docs/frontend/brush-live-preview.md).
//
// Adding directions (paint, reveal) composite source-over, subtracting
// directions (content erase, mask hide) destination-out — the soft,
// proportional alpha subtract. The stroke
// opacity is the ceiling for the whole effect, applied here exactly once.
// Composite state is reset before returning.

import type { BrushTarget } from '@/types/brush'
import type { RasterSurface } from '@/types/canvas'

/** Whether a target's stroke removes alpha (content erase, mask hide) rather than adding. */
function subtractsAlpha(target: BrushTarget): boolean {
  return target.mode === 'erase'
}

/**
 * Apply `effect` onto `destination` at `opacity` with the target's
 * composite mode, the effect's top-left at `at` (integer destination
 * pixels; the origin for the stroke commit, where a full-size scratch
 * meets a full-size clone). The effect is always drawn whole: an opacity
 * draw of a sub-rectangle of an image rounds differently from a whole-image
 * draw, so callers that only want part of an effect limit the destination
 * with a clip instead (the live preview) — that keeps every caller's bytes
 * identical to the commit's.
 */
export function applyStrokeComposite(
  destination: RasterSurface,
  target: BrushTarget,
  effect: CanvasImageSource,
  opacity: number,
  at: { x: number; y: number } = { x: 0, y: 0 },
): void {
  const ctx = destination.ctx
  ctx.globalAlpha = opacity
  ctx.globalCompositeOperation = subtractsAlpha(target) ? 'destination-out' : 'source-over'
  ctx.drawImage(effect, at.x, at.y)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  destination.markDirty()
}
