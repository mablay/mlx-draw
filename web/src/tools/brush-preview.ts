// tools/brush-preview.ts
//
// The brush live-preview compositor: a sprite-sized picture of what the
// sprite would look like with a brush effect applied — one dab under a
// hovering pointer, or a stroke in progress — without
// touching the sprite's own content, mask or composite
// (@doc docs/frontend/brush-live-preview.md).
//
// Erase and hide remove pixels, so no overlay drawn on top of the sprite
// can show them; the preview replaces the sprite's picture instead (the
// sprite node shows `view` as its transient view). `view` starts as the
// sprite's composite and is only ever recomputed inside dirty rectangles —
// the dab's old and new footprint, and the area a stroke changed since the
// last render — so a frame costs a handful of brush-sized draw calls
// however large the sprite is.
//
// Inside a dirty rectangle the recompositing is the commit's own sequence
// limited to that rectangle: the effect (the stroke's scratch, or the
// hovering dab) is applied to the content
// or to the preview's mask picture through the shared stroke-composite primitive
// (tools/brush-composite.ts), then content is kept through mask
// (canvas/raster.ts `compositeThroughMask`'s destination-in). Plain copies
// of a rectangle are exact, and every blending draw is the same whole-image
// draw the commit makes, limited by a clip — so the preview is
// byte-identical to the composite a release produces.
//
// The mask picture (`maskView`) is the sprite's mask with the effect
// applied, kept current in the same dirty rectangles: the mask view tint
// draws it, so tint and picture always agree. It exists once a mask mode
// has been previewed; paint and erase never need it. Pure browser-canvas
// module: no Konva, no store, no pointer events.

import { cloneRasterSurface, compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import type { BrushTarget } from '@/types/brush'
import type { RasterSurface } from '@/types/canvas'
import { applyStrokeComposite } from '@/tools/brush-composite'
import { clipRect, unionRects, type BrushDab, type PixelRect } from '@/tools/brush-coverage'

/** What the preview shows on top of the sprite's own pixels. */
export interface BrushPreviewEffect {
  target: BrushTarget
  /** The stroke opacity — the ceiling for the whole effect. */
  opacity: number
  /**
   * A stroke in progress: its scratch, the area it covers so far, and the
   * part that changed since the previous render. Null for a hovering brush.
   */
  stroke: { scratch: RasterSurface; bounds: PixelRect | null; changes: PixelRect | null } | null
  /** The dab a click at the hovering pointer would place; null beside the raster and during a stroke. */
  dab: BrushDab | null
}

export interface BrushPreview {
  /** The preview picture, sized like the sprite's rasters. */
  readonly view: RasterSurface
  /** The mask with the effect applied, sized like the view; null until a mask effect was rendered. */
  readonly maskView: RasterSurface | null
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
  let maskView: RasterSurface | null = null
  // The effect pixels of the rectangle being recomputed, in rectangle space.
  let effectWork: RasterSurface | null = null
  // What `view` currently shows beyond the base: the last rendered
  // effect's identity and the area it covered.
  let shown: { effect: BrushPreviewEffect; area: PixelRect | null } | null = null

  /** Run `draw` limited to `rect` of `surface`, which is cleared first. */
  function redrawRect(surface: RasterSurface, rect: PixelRect, draw: () => void): void {
    const { ctx } = surface
    ctx.save()
    ctx.beginPath()
    ctx.rect(rect.x, rect.y, rect.width, rect.height)
    ctx.clip()
    ctx.clearRect(rect.x, rect.y, rect.width, rect.height)
    draw()
    ctx.restore()
    surface.markDirty()
  }

  function recompose(rect: PixelRect, effect: BrushPreviewEffect | null): void {
    const { x, y, width, height } = rect
    const at = { x, y }

    // The effect pixels of the rectangle, at the work surface's origin:
    // the stroke's scratch copied 1:1, or the dab exactly as a click
    // writes it.
    let effectCanvas: HTMLCanvasElement | null = null
    if (effect) {
      effectWork = workSurface(effectWork, width, height)
      const work = effectWork.ctx
      work.clearRect(0, 0, width, height)
      const scratch = effect.stroke?.scratch
      if (scratch) work.drawImage(scratch.canvas, x, y, width, height, 0, 0, width, height)
      const { dab } = effect
      if (dab) dab.write(effectWork, { x: dab.bounds.x - x, y: dab.bounds.y - y })
      effectCanvas = effectWork.canvas
    }

    const maskTarget = effect?.target.kind === 'sprite-alpha'
    const mask = maskView
    // Blending draws are whole-image draws at an integer offset, like the
    // commit's and compositeThroughMask's; the clip limits them (and
    // destination-in, which would otherwise clear everything outside its
    // source) to the rectangle. Work surfaces may be larger than the
    // rectangle; their leftovers land outside the clip.
    if (mask) {
      // Without a mask effect the plain copy alone restores the rectangle.
      redrawRect(mask, rect, () => {
        mask.ctx.drawImage(base.mask.canvas, x, y, width, height, x, y, width, height)
        if (maskTarget && effectCanvas) {
          applyStrokeComposite(mask, effect.target, effectCanvas, effect.opacity, at)
        }
      })
    }

    redrawRect(view, rect, () => {
      const { ctx } = view
      ctx.drawImage(base.content.canvas, x, y, width, height, x, y, width, height)
      if (effect && effectCanvas && !maskTarget) {
        applyStrokeComposite(view, effect.target, effectCanvas, effect.opacity, at)
      }
      ctx.globalCompositeOperation = 'destination-in'
      ctx.drawImage((mask ?? base.mask).canvas, 0, 0)
    })
  }

  return {
    view,
    get maskView() {
      return maskView
    },
    get content() {
      return base.content
    },
    get mask() {
      return base.mask
    },
    rebase(nextContent: RasterSurface, nextMask: RasterSurface): void {
      base = { content: nextContent, mask: nextMask }
      compositeThroughMask(nextContent, nextMask, view)
      if (maskView) {
        maskView.ctx.clearRect(0, 0, maskView.width, maskView.height)
        maskView.ctx.drawImage(nextMask.canvas, 0, 0)
        maskView.markDirty()
      }
      shown = null
    },
    render(effect: BrushPreviewEffect | null): void {
      // Made here, not per rectangle: a brush beside the sprite changes no
      // pixel, but the mask picture must exist for the tint.
      if (effect?.target.kind === 'sprite-alpha') maskView ??= cloneRasterSurface(base.mask)
      const area = unionRects(effect?.stroke?.bounds ?? null, effect?.dab?.bounds ?? null)
      const continues =
        shown !== null &&
        effect !== null &&
        effect.stroke !== null &&
        sameTarget(shown.effect.target, effect.target) &&
        shown.effect.opacity === effect.opacity &&
        shown.effect.stroke?.scratch === effect.stroke.scratch
      // The same stroke continuing: only its changes. Anything else: restore
      // everything shown so far and draw the new effect whole.
      const changed = continues
        ? (effect?.stroke?.changes ?? null)
        : unionRects(shown?.area ?? null, area)
      const dirty = clipRect(changed, view.width, view.height)
      shown = effect ? { effect, area } : null
      if (dirty) recompose(dirty, effect)
    },
  }
}
