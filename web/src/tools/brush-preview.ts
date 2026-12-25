// tools/brush-preview.ts
//
// The brush live-preview compositor: a sprite-sized picture of what the
// sprite would look like with a brush effect applied — one dab under a
// hovering pointer, or a stroke in progress exactly as stamped — without
// touching the sprite's own content, mask or composite
// (@doc docs/frontend/brush-live-preview.md).
//
// Erase and hide remove pixels, so no overlay drawn on top of the sprite
// can show them; the preview replaces the sprite's picture instead (the
// sprite node shows `view` as its transient view). `view` starts as the
// sprite's composite and is only ever recomputed inside dirty rectangles —
// the dab's old and new footprint, and the area a stroke stamped since the
// last render — so a frame costs a handful of brush-sized draw calls
// however large the sprite is.
//
// Inside a dirty rectangle the recompositing is the commit's own sequence
// limited to that rectangle: the effect (stroke scratch, then the tip dab
// over it — the order the release stamps them) is applied to the content
// or to a copy of the mask through the shared stroke-composite primitive
// (tools/brush-composite.ts), then content is kept through mask
// (canvas/raster.ts `compositeThroughMask`'s destination-in). Plain copies
// of a rectangle are exact, and every blending draw is the same whole-image
// draw the commit makes, limited by a clip — so the preview is
// byte-identical to the composite a release produces. Pure browser-canvas
// module: no Konva, no store, no pointer events.

import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import type { BrushTarget } from '@/types/brush'
import type { RasterSurface } from '@/types/canvas'
import { applyStrokeComposite } from '@/tools/brush-composite'
import { clipRect, unionRects, type PixelRect } from '@/tools/brush-stamp'
import { tipBounds, type BrushTip } from '@/tools/brush-stroke'

/** What the preview shows on top of the sprite's own pixels. */
export interface BrushPreviewEffect {
  target: BrushTarget
  /** The stroke opacity — the ceiling for the whole effect. */
  opacity: number
  /**
   * A stroke in progress: its scratch, everything stamped into it so far,
   * and the part stamped since the previous render. Null for a hover dab.
   */
  stroke: { scratch: RasterSurface; bounds: PixelRect | null; changes: PixelRect | null } | null
  /** The dab a click at the pointer would place; mid-stroke, the closing dab the release stamps (null: none). */
  tip: BrushTip | null
}

export interface BrushPreview {
  /** The preview picture, sized like the sprite's rasters. */
  readonly view: RasterSurface
  /** The content and mask the preview is computed from. */
  readonly content: RasterSurface
  readonly mask: RasterSurface
  /** Recompute the whole view from a new content/mask pair of the same size. */
  rebase(content: RasterSurface, mask: RasterSurface): void
  /** Show `effect` (null: the sprite unchanged), recomputing only what changed. */
  render(effect: BrushPreviewEffect | null): void
}

function sameTarget(a: BrushTarget, b: BrushTarget): boolean {
  return a.kind === b.kind && a.mode === b.mode && a.spriteId === b.spriteId
}

/** Reusable work surface, grown (never shrunk) to at least `width`×`height`. */
function workSurface(current: RasterSurface | null, width: number, height: number): RasterSurface {
  if (current && current.width >= width && current.height >= height) return current
  return createRasterSurface(
    Math.max(width, current?.width ?? 0),
    Math.max(height, current?.height ?? 0),
  )
}

export function createBrushPreview(content: RasterSurface, mask: RasterSurface): BrushPreview {
  const view = compositeThroughMask(content, mask)
  let base = { content, mask }
  // The effect pixels of the rectangle being recomputed, and the
  // effect-applied mask copy for mask targets, both in rectangle space.
  let effectWork: RasterSurface | null = null
  let maskWork: RasterSurface | null = null
  // What `view` currently shows beyond the base: the last rendered
  // effect's identity and the area it covered.
  let shown: { effect: BrushPreviewEffect; area: PixelRect | null; tip: PixelRect | null } | null =
    null

  function recompose(rect: PixelRect, effect: BrushPreviewEffect | null): void {
    const { x, y, width, height } = rect
    const at = { x, y }

    // The effect pixels of the rectangle, at the work surface's origin:
    // the stroke's scratch copied 1:1, the tip stamped over it exactly as
    // a click stamps it.
    let effectCanvas: HTMLCanvasElement | null = null
    if (effect) {
      effectWork = workSurface(effectWork, width, height)
      const work = effectWork.ctx
      work.clearRect(0, 0, width, height)
      const scratch = effect.stroke?.scratch
      if (scratch) work.drawImage(scratch.canvas, x, y, width, height, 0, 0, width, height)
      if (effect.tip) work.drawImage(effect.tip.image, effect.tip.x - x, effect.tip.y - y)
      effectCanvas = effectWork.canvas
    }

    // Blending draws are whole-image draws at an integer offset, like the
    // commit's and compositeThroughMask's; the clip limits them (and
    // destination-in, which would otherwise clear everything outside its
    // source) to the rectangle. Work surfaces may be larger than the
    // rectangle; their leftovers land outside the clip.
    const ctx = view.ctx
    ctx.save()
    ctx.beginPath()
    ctx.rect(x, y, width, height)
    ctx.clip()
    ctx.clearRect(x, y, width, height)
    ctx.drawImage(base.content.canvas, x, y, width, height, x, y, width, height)

    let maskImage: HTMLCanvasElement = base.mask.canvas
    let maskAt = { x: 0, y: 0 }
    if (effect && effectCanvas) {
      if (effect.target.kind === 'sprite-content') {
        applyStrokeComposite(view, effect.target, effectCanvas, effect.opacity, at)
      } else {
        maskWork = workSurface(maskWork, width, height)
        maskWork.ctx.clearRect(0, 0, width, height)
        maskWork.ctx.drawImage(base.mask.canvas, x, y, width, height, 0, 0, width, height)
        applyStrokeComposite(maskWork, effect.target, effectCanvas, effect.opacity)
        maskImage = maskWork.canvas
        maskAt = at
      }
    }

    ctx.globalCompositeOperation = 'destination-in'
    ctx.drawImage(maskImage, maskAt.x, maskAt.y)
    ctx.restore()
    view.markDirty()
  }

  return {
    view,
    get content() {
      return base.content
    },
    get mask() {
      return base.mask
    },
    rebase(nextContent: RasterSurface, nextMask: RasterSurface): void {
      base = { content: nextContent, mask: nextMask }
      compositeThroughMask(nextContent, nextMask, view)
      shown = null
    },
    render(effect: BrushPreviewEffect | null): void {
      const tip = effect?.tip ? tipBounds(effect.tip) : null
      const continues =
        shown !== null &&
        effect !== null &&
        sameTarget(shown.effect.target, effect.target) &&
        shown.effect.opacity === effect.opacity &&
        shown.effect.stroke?.scratch === effect.stroke?.scratch
      // The same stroke (or the same hover target) continuing: only its new
      // stamps and the moved tip changed. Anything else: restore everything
      // shown so far and draw the new effect whole.
      const changed = continues
        ? unionRects(shown?.tip ?? null, effect?.stroke?.changes ?? null)
        : unionRects(shown?.area ?? null, effect?.stroke?.bounds ?? null)
      const dirty = clipRect(unionRects(changed, tip), view.width, view.height)
      shown = effect ? { effect, area: unionRects(effect.stroke?.bounds ?? null, tip), tip } : null
      if (dirty) recompose(dirty, effect)
    },
  }
}
