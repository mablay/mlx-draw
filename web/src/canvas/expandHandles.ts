// canvas/expandHandles.ts
//
// What Expand shows with its frame: where the tint of the new area lies in
// the world, and the readout label's text. The frame's outline and handles
// are shared geometry (canvas/frameHandles.ts).
//
// (@doc docs/frontend/expand.md#handles)
//
// Pure: no store access, no Konva nodes.

import type { ExpandPlan } from '@/canvas/expandPlan'
import { sourceFittingTransform } from '@/canvas/sprite'
import type { CanvasSprite, Transform } from '@/types/canvas'

/** Where the Expand tint lies: the part of the reduced hole inside the frame, and its world placement. */
export interface ExpandTintPlacement {
  /** The rect of the reduced mask inside the frame, in mask pixels (fractional). */
  crop: { x: number; y: number; width: number; height: number }
  /** The cropped image's world placement: it spans exactly the frame. */
  transform: Transform
}

/**
 * Place the reduced hole (`maskWidth × maskHeight`, covering the plan's
 * render rect) in the world, cut to the frame: the render surplus beyond
 * the frame is cut from the result, so the tint stops at the frame's
 * outline too.
 */
export function expandTintPlacement(
  sprite: CanvasSprite,
  plan: Pick<ExpandPlan, 'extension' | 'renderMargins'>,
  maskWidth: number,
  maskHeight: number,
): ExpandTintPlacement {
  const m = plan.renderMargins
  const e = plan.extension
  const rectW = sprite.content.width + m.left + m.right
  const rectH = sprite.content.height + m.top + m.bottom
  const kx = maskWidth / rectW
  const ky = maskHeight / rectH
  const frameW = sprite.content.width + e.left + e.right
  const frameH = sprite.content.height + e.top + e.bottom
  const crop = {
    x: (m.left - e.left) * kx,
    y: (m.top - e.top) * ky,
    width: frameW * kx,
    height: frameH * ky,
  }
  return {
    crop,
    transform: sourceFittingTransform(sprite, crop.width, crop.height, e),
  }
}

/** The readout label's lines, from the plan's readout. */
export function expandReadoutLines(readout: ExpandPlan['readout']): string[] {
  const changed = (['left', 'top', 'right', 'bottom'] as const)
    .filter((side) => readout.changedPercent[side] !== 0)
    .map((side) => {
      const percent = readout.changedPercent[side]
      return `${side} ${percent < 0 ? '−' : '+'}${Math.round(Math.abs(percent))} %`
    })
  return [
    `${readout.width} × ${readout.height}`,
    changed.join(', '),
    `new area at ${Math.round(readout.detail * 100)} % detail`,
  ].filter((line) => line.length > 0)
}
