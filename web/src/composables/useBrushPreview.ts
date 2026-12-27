// composables/useBrushPreview.ts
//
// Module-singleton brush live preview
// (@doc docs/frontend/brush-live-preview.md): while the
// brush hovers a sprite, that sprite shows how it would look after a click
// there; while a stroke runs, the stamps it has placed (from the
// initial dab at the press point on) plus the closing dab at the pointer —
// which is what a release commits. Every paint
// mode shows its true result — paint lands under the mask like a real
// stroke, erase and hide let what is beneath show through, reveal brings
// hidden content back.
//
// The preview is the sprite's transient view (the sprite node swaps its
// composite image for `view`, the way Liquify and 3D Turn do), computed by
// the pure compositor in tools/brush-preview.ts. Two inputs feed it: the
// hover pushed by the brush cursor layer, and the stroke driven by the
// brush engine. A running stroke wins over the hover; when it ends, the
// latest hover shows again on the committed result.
//
// Renders are coalesced to one per animation frame. At most one compositor
// exists, for the one sprite under the brush: it is reused (rebased) for
// another sprite of the same size, rebuilt when the sprite's content or
// mask is swapped (stroke commits, undo/redo, generation), and dropped
// when nothing is previewed. The preview never writes document state.

import { shallowRef, watch } from 'vue'
import type { BrushSettings, BrushTarget } from '@/types/brush'
import type { CanvasSprite, SpriteId, Vector2 } from '@/types/canvas'
import {
  createBrushPreview,
  type BrushPreview,
  type BrushPreviewEffect,
} from '@/tools/brush-preview'
import { brushTipAt, type LocalStrokeRasterizer } from '@/tools/brush-stroke'
import { useDocumentReader } from './useDocumentReader'

/** The preview picture, in the target's local raster space. */
interface BrushPreviewView {
  canvas: HTMLCanvasElement
  /** The sprite's mask with the effect applied, for the mask view tint; null outside the mask modes. */
  mask: HTMLCanvasElement | null
  rect: { x: number; y: number; width: number; height: number }
  /** Bumped per render, so a consumer can redraw a canvas whose element did not change. */
  version: number
}

/** A brush hovering a sprite: a click at `local` would place one dab. */
interface BrushHoverInput {
  target: BrushTarget
  settings: BrushSettings
  /** The paint color; ignored for every target but content paint. */
  color: string
  local: Vector2
}

interface RunningStroke {
  target: BrushTarget
  opacity: number
  rasterizer: LocalStrokeRasterizer
}

const doc = useDocumentReader()

const targetId = shallowRef<SpriteId | null>(null)
const view = shallowRef<BrushPreviewView | null>(null)

let hover: BrushHoverInput | null = null
let stroke: RunningStroke | null = null
let compositor: { preview: BrushPreview; spriteId: SpriteId } | null = null
let frame: number | null = null
let version = 0

function schedule(): void {
  if (frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    flush()
  })
}

function release(): void {
  compositor = null
  targetId.value = null
  view.value = null
}

/** The compositor for `sprite`, current with its content and mask. */
function compositorFor(sprite: CanvasSprite): BrushPreview {
  const current = compositor
  if (current?.spriteId === sprite.id) {
    const { preview } = current
    if (preview.content !== sprite.content || preview.mask !== sprite.mask) {
      preview.rebase(sprite.content, sprite.mask)
    }
    return preview
  }
  const reusable =
    current &&
    current.preview.view.width === sprite.content.width &&
    current.preview.view.height === sprite.content.height
  const preview = reusable ? current.preview : createBrushPreview(sprite.content, sprite.mask)
  if (reusable) preview.rebase(sprite.content, sprite.mask)
  compositor = { preview, spriteId: sprite.id }
  return preview
}

function effectFor(sprite: CanvasSprite): BrushPreviewEffect | null {
  if (stroke) {
    const { rasterizer } = stroke
    return {
      target: stroke.target,
      opacity: stroke.opacity,
      stroke: {
        scratch: rasterizer.scratch,
        bounds: rasterizer.bounds,
        changes: rasterizer.takeChanges(),
      },
      tip: rasterizer.closingTip,
    }
  }
  if (!hover) return null
  const raster = hover.target.kind === 'sprite-alpha' ? sprite.mask : sprite.content
  return {
    target: hover.target,
    opacity: hover.settings.opacity,
    stroke: null,
    tip: brushTipAt(hover.target, hover.settings, hover.color, raster, hover.local),
  }
}

function flush(): void {
  const spriteId = stroke?.target.spriteId ?? hover?.target.spriteId ?? null
  const sprite = spriteId ? doc.sprites.value.find((s) => s.id === spriteId) : undefined
  if (!sprite) {
    release()
    return
  }
  const preview = compositorFor(sprite)
  const effect = effectFor(sprite)
  preview.render(effect)
  targetId.value = sprite.id
  view.value = {
    canvas: preview.view.canvas,
    mask: effect?.target.kind === 'sprite-alpha' ? (preview.maskView?.canvas ?? null) : null,
    rect: { x: 0, y: 0, width: preview.view.width, height: preview.view.height },
    version: ++version,
  }
}

// A content or mask swap under a previewed sprite (undo/redo, a finished
// generation) re-renders on the new pixels even when the pointer is still.
watch(
  () => {
    const id = targetId.value
    const sprite = id ? doc.sprites.value.find((s) => s.id === id) : undefined
    return [sprite, sprite?.content, sprite?.mask] as const
  },
  ([sprite, content, mask], [previous, previousContent, previousMask]) => {
    // A new target is the flush's own doing; only the same sprite's pixels
    // changing (or the sprite going away) needs another render.
    const swapped = sprite === previous && (content !== previousContent || mask !== previousMask)
    if (swapped || (previous && !sprite)) schedule()
  },
)

/** Show what a click would do (null: no brush over a sprite). */
function showHover(input: BrushHoverInput | null): void {
  hover = input
  schedule()
}

/**
 * A stroke began (its initial dab is already stamped): from now on the
 * preview follows its rasterizer. The press renders at once rather than on
 * the next frame, so pressing shows its dab without delay.
 */
function beginStroke(
  target: BrushTarget,
  opacity: number,
  rasterizer: LocalStrokeRasterizer,
): void {
  stroke = { target, opacity, rasterizer }
  if (frame !== null) {
    cancelAnimationFrame(frame)
    frame = null
  }
  flush()
}

/** The running stroke stamped further. */
function strokeUpdated(): void {
  if (stroke) schedule()
}

/**
 * The stroke ended (committed or cancelled). The preview keeps showing the
 * stroke until the next frame, which renders the hover on whatever the
 * sprite now holds — the committed pixels match the preview exactly, so
 * nothing jumps.
 */
function endStroke(): void {
  stroke = null
  schedule()
}

export function useBrushPreview() {
  return { targetId, view, showHover, beginStroke, strokeUpdated, endStroke }
}
