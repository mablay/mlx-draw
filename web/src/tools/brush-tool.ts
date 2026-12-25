// tools/brush-tool.ts
//
// Brush tool — bindings:
//  - sprite/drag/[]   → paint binding; the sprite resolves through
//                       brushSpriteAt (with a selection, only selected
//                       sprites are painted), the target layer (content
//                       paint/erase, mask reveal/hide) from lastBrushMode
//                       through brushTargetFor
//  - canvas/drag/[]   → the same paint binding, so a stroke on the one
//                       selected sprite may start beside it
//  - sprite/drag/alt  → adjust-brush-size gesture (usePointerSession)
//  - sprite/drag/alt+shift  → adjust-brush-hardness gesture
//  - sprite/drag/alt+meta   → adjust-brush-opacity gesture
// The gesture-vs-paint gate is real: at pointerdown, the dispatcher matches
// exactly one of these per the active modifier set, so alt-drag never
// produces paint and plain drag never adjusts a property.

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { useBrushEngine } from '@/composables/useBrushEngine'
import { commitPreparedCommand } from '@/application/commit'
import { usePointerSession } from '@/composables/usePointerSession'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { brushSpriteAt } from '@/tools/brush-hover'
import { pixelToHex, sampleCompositedPixel } from '@/tools/eyedropper'
import { brushTargetFor, isMaskMode, type BrushSettings } from '@/types/brush'
import { isTextSprite } from '@/canvas/document'
import { useToastStore } from '@/composables/useToastStore'
import type { ModifierKey, PointerTarget } from '@/types/pointer-bindings'

export const brushTool: Tool = {
  id: 'brush',
  bindings: [
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'paint-stroke',
      description: 'Drag on a sprite to paint a stroke on the active target',
      handler: paintStrokeHandler,
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'paint-stroke',
      description: 'Drag beside the selected sprite to paint a stroke clipped to its edges',
      handler: paintStrokeHandler,
    },
    {
      event: 'drag',
      target: 'sprite',
      modifiers: ['alt'],
      session: 'adjust-brush-size',
      description: 'Alt-drag horizontally to adjust brush size without painting',
      handler: makeGestureHandler(() => useUiPrefs().lastBrushSettings.value.sizeRatio),
    },
    {
      event: 'drag',
      target: 'sprite',
      modifiers: ['alt', 'shift'],
      session: 'adjust-brush-hardness',
      description: 'drag vertically to adjust brush hardness without painting',
      handler: makeGestureHandler(() => useUiPrefs().lastBrushSettings.value.hardness),
    },
    {
      event: 'drag',
      target: 'sprite',
      modifiers: ['alt', 'meta'],
      session: 'adjust-brush-opacity',
      description: 'drag horizontally to adjust brush opacity without painting',
      handler: makeGestureHandler(() => useUiPrefs().lastBrushSettings.value.opacity),
    },
  ],
  onDeactivate() {
    // Drop any in-flight paint stroke AND any in-flight gesture so
    // switching tools mid-stroke never leaves a dangling session.
    useBrushEngine().cancelStroke()
    usePointerSession().end()
  },
}

function paintStrokeHandler(
  ctx: PointerSessionContext,
  _modifiers?: readonly ModifierKey[],
  _target?: PointerTarget,
): ActivePointerSession | void {
  // Hold-`w` eyedropper: while the gesture is armed, the paint binding
  // downgrades to a sampler — the composited pixel under the pointer
  // becomes the brush color pref (the Brush Settings Panel swatch reads
  // the same ref), and no raster is touched. A transparent sample (empty
  // canvas) keeps the current color. The session ends immediately; the
  // brush state (target, mode, stroke scratch) is untouched.
  if (useSessionState().eyedropperActive.value) {
    const pixel = sampleCompositedPixel(ctx.stage, ctx.event.clientX, ctx.event.clientY)
    if (pixel) useUiPrefs().lastBrushColor.value = pixelToHex(pixel)
    return
  }

  const prefs = useUiPrefs()
  const rect = ctx.stage.container().getBoundingClientRect()
  const screen = { x: ctx.event.clientX - rect.left, y: ctx.event.clientY - rect.top }
  const sprites = useDocumentReader().sprites.value
  const selected = useSessionState().selectedSpriteIds.value
  const hit = brushSpriteAt(ctx.stage, screen, sprites, selected)
  if (!hit) return // nothing paintable under the press
  // A text box's content is rendered from its text: only its mask paints
  // until the text is rasterized (@doc docs/frontend/text-boxes.md#what-a-text-box-allows).
  if (!isMaskMode(prefs.lastBrushMode.value) && isTextSprite(hit.sprite)) {
    useToastStore().push('Rasterize the text first to paint on it', 'info')
    return
  }
  const target_ = brushTargetFor(prefs.lastBrushMode.value, hit.sprite.id)

  const settings: BrushSettings = prefs.lastBrushSettings.value
  const engine = useBrushEngine()
  const started = engine.beginStroke(target_, settings, ctx.worldPoint, ctx.stage)
  if (!started) return
  return {
    update(event) {
      engine.updateStroke(event)
    },
    end() {
      // Raster-heavy exception: the stroke commits through the prepared-
      // command entry (src/application/commit.ts), not a semantic action —
      // the command carries before/after rasters, not JSON-safe data.
      commitPreparedCommand(engine.endStroke())
    },
  }
}

function makeGestureHandler(
  readCurrent: () => number,
): (ctx: PointerSessionContext) => ActivePointerSession {
  return (ctx) => {
    const ps = usePointerSession()
    ps.begin(ctx.event, readCurrent())
    return {
      update(event) {
        ps.update(event)
      },
      end() {
        ps.end()
      },
    }
  }
}
