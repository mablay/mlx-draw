// composables/useBrushEngine.ts
//
// Module-singleton brush engine. Owns the pointer-input side of a brush
// stroke: coalesced/pointer-event → local-point conversion, feeding the
// brush live preview (composables/useBrushPreview.ts — the target sprite
// shows the stroke's true result while it runs), and the stroke lifecycle
// (begin/update/end/cancel — tool switching or any other mid-stroke
// abandonment goes through cancelStroke and produces no command). The
// brush tool's paint binding is a thin shell that resolves the target from
// the pointer event + UI prefs and then delegates to
// beginStroke/updateStroke/endStroke.
//
// All raster work is delegated to the shared input-agnostic local-stroke
// rasterizer (tools/brush-stroke.ts) — the same object the semantic
// `sprite-paint-stroke` action drives, so the pointer path and semantic
// dispatch cannot drift apart byte-wise. The engine resolves the target
// raster to the appropriate per-sprite layer (`sprite.content` for
// sprite-content, `sprite.mask` for sprite-alpha) at beginStroke and feeds
// it to the rasterizer together with the explicit color/settings.
//
// The committed command is built only through the shared paint-command
// factory (composables/usePaintStrokeCommand.ts): its initial exec (run by
// the command stack on push) applies the after snapshot exactly once
// through the document store's `setSpriteContent` / `setSpriteMask` write
// funnel, which handles recompositing and Konva cache invalidation. The
// live document raster is never drawn into and the write funnel is never
// called here.

import type Konva from 'konva'
import { type BrushSettings, type BrushTarget } from '@/types/brush'
import { type CanvasSprite, type SpriteId, type RasterSurface, type Vector2 } from '@/types/canvas'
import { type PaintStrokeCommand } from '@/types/command'
import { beginLocalStroke, type LocalStrokeRasterizer } from '@/tools/brush-stroke'
import { createPaintStrokeCommand } from './usePaintStrokeCommand'
import { useBrushPreview } from './useBrushPreview'
import { useDocumentStore } from './useDocumentStore'
import { useUiPrefs } from './useUiPrefs'
import { screenToWorld, worldToLocal } from '@/tools/brush-coords'

// ---------------------------------------------------------------------------
// Running-stroke state
// ---------------------------------------------------------------------------

interface RunningStroke {
  target: BrushTarget
  /** Convenience — `target.spriteId` for sprite-content/sprite-alpha. */
  spriteId: SpriteId
  settings: BrushSettings
  /** The target's live Konva.Group, resolved from the stage by `.sprite-<id>`
   *  for sprite targets. */
  konvaNode: Konva.Group | null
  /** The target's live RasterSurface (content or mask), depending on `target.kind`. */
  targetRaster: RasterSurface | null
  /** The shared local-stroke rasterizer driving this stroke. */
  rasterizer: LocalStrokeRasterizer | null
  /** The stage the stroke's pointer events are mapped through. */
  stage: Konva.Stage
}

const state: { stroke: RunningStroke | null } = { stroke: null }

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface BrushEngine {
  beginStroke(
    target: BrushTarget,
    settings: BrushSettings,
    startWorld: Vector2,
    stage: Konva.Stage,
  ): boolean
  updateStroke(event: PointerEvent): void
  endStroke(): PaintStrokeCommand | null
  cancelStroke(): void
  readonly isActive: boolean
  readonly target: BrushTarget | null
}

export function useBrushEngine(): BrushEngine {
  const doc = useDocumentStore()

  function findKonvaGroup(stage: Konva.Stage, id: SpriteId): Konva.Group | null {
    // Double-cast through unknown: Konva's findOne return type under
    // exactOptionalPropertyTypes has Container<NodeConfig>-shaped variance
    // that doesn't directly satisfy `Konva.Group`. The runtime value is
    // the Group by class-name selector; the cast recovers the nominal
    // type so internal fields (konvaNode) stay typed.
    return (stage.findOne(`.sprite-${id}`) as unknown as Konva.Group | null) ?? null
  }

  function findTargetLayer(sprite: CanvasSprite, kind: BrushTarget['kind']): RasterSurface | null {
    if (kind === 'sprite-content') return sprite.content
    if (kind === 'sprite-alpha') return sprite.mask
    return null
  }

  function beginStroke(
    target: BrushTarget,
    settings: BrushSettings,
    startWorld: Vector2,
    stage: Konva.Stage,
  ): boolean {
    if (state.stroke !== null) cancelStroke()

    const node = findKonvaGroup(stage, target.spriteId)
    if (!node) return false
    const sprite = doc.sprites.value.find((o) => o.id === target.spriteId)
    if (!sprite) return false
    const layer = findTargetLayer(sprite, target.kind)
    if (!layer) return false
    const konvaNode: Konva.Group = node
    const targetRaster = layer

    const startLocal = worldToLocal(konvaNode, startWorld)
    // The pointer path resolves the paint value from the last-used brush
    // color pref; the rasterizer ignores it for sprite-alpha targets
    // (their stamps are always opaque white).
    const contentColor = useUiPrefs().lastBrushColor.value
    const rasterizer = beginLocalStroke(target, settings, contentColor, targetRaster, startLocal)

    const running: RunningStroke = {
      target,
      spriteId: target.spriteId,
      settings,
      konvaNode,
      targetRaster,
      rasterizer,
      stage,
    }

    state.stroke = running
    useBrushPreview().beginStroke(target, settings.opacity, rasterizer)
    return true
  }

  function updateStroke(event: PointerEvent): void {
    const stroke = state.stroke
    if (!stroke || !stroke.konvaNode || !stroke.rasterizer) return
    // Walk coalesced pointer events so fast strokes don't skip points.
    // Falls back to the single event on browsers/touch paths that don't
    // deliver coalesced events — still correct, just less smooth.
    const stage = stroke.stage
    const coalesced = (event as PointerEvent).getCoalescedEvents?.() ?? [event]
    const containerRect = stage.container().getBoundingClientRect()
    const localFor = (ev: PointerEvent): Vector2 => {
      const screen = {
        x: ev.clientX - containerRect.left,
        y: ev.clientY - containerRect.top,
      }
      const worldForEv = screenToWorld(stage, screen)
      return worldToLocal(stroke.konvaNode!, worldForEv)
    }
    const locals: Vector2[] = []
    for (const ev of coalesced) {
      locals.push(localFor(ev))
    }
    stroke.rasterizer.addPoints(locals)
    useBrushPreview().strokeUpdated()
  }

  function endStroke(): PaintStrokeCommand | null {
    const stroke = state.stroke
    if (!stroke) return null
    state.stroke = null
    try {
      if (!stroke.rasterizer) return null

      // The rasterizer commits exactly what it stamped onto a detached
      // clone of the target layer — what the live preview shows at this
      // moment. The live document raster is not drawn
      // into and the store's write funnel is not called here — the
      // command's initial exec (run by the stack on push) applies the
      // after snapshot exactly once through the funnel.
      const { before, after } = stroke.rasterizer.finish()
      return createPaintStrokeCommand(stroke.target, before, after)
    } finally {
      useBrushPreview().endStroke()
    }
  }

  function cancelStroke(): void {
    const stroke = state.stroke
    if (!stroke) return
    state.stroke = null
    useBrushPreview().endStroke()
  }

  return {
    beginStroke,
    updateStroke,
    endStroke,
    cancelStroke,
    get isActive() {
      return state.stroke !== null
    },
    get target() {
      return state.stroke?.target ?? null
    },
  }
}
