// tools/entity-mask-tool.ts
//
// Magic Mask tool: one visible, refinable segmentation session over the
// flattened sprite stack inside a user-drawn frame box. The session state
// machine lives in composables/useMagicMask; this file is only the pointer
// surface that feeds it.
//
// Gesture map (per session state):
//  - 'framing'  — a plain pointerdown starts the frame drag; the returned
//                 ActivePointerSession owns pointerdown→pointerup and the
//                 frame is committed at release (placeFrame self-guards
//                 tiny drags and a running generation job). Started over
//                 a sprite, a release without travel adopts that sprite.
//  - 'aiming' /
//    'refining' — a plain pointerdown commits a positive point, an alt
//                 pointerdown a negative one; commitPoint owns every gate
//                 (marker-proximity removal, painted-pixel check, refine).
//
// Why one plain binding instead of separate drag+click entries: the
// dispatcher's drag alias matches a plain 'drag' binding on pointerdown
// before any later 'click' binding is consulted, so separate entries would
// make one of the two gestures unreachable. The state check inside the
// handler is the only reliable discriminator. Alt keeps its own entry
// because modifier arrays match exactly.

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { useMagicMask } from '@/composables/useMagicMask'

const CLICK_TRAVEL_PX = 4

export const entityMaskTool: Tool = {
  id: 'entity-mask',
  bindings: [
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'magic-mask-frame',
      description:
        'Drag on canvas to place the entity frame; a plain press inside a live session commits a positive point',
      handler: positivePressHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'magic-mask-frame',
      description:
        'Drag starting over a sprite to place the entity frame; a plain press inside a live session commits a positive point',
      handler: positivePressHandler,
    },
    {
      target: 'canvas',
      event: 'click',
      modifiers: ['alt'],
      session: 'magic-mask-points',
      description: 'Alt+press on canvas commits a negative (exclude) point',
      handler: negativePressHandler,
    },
    {
      target: 'sprite',
      event: 'click',
      modifiers: ['alt'],
      session: 'magic-mask-points',
      description: 'Alt+press on a sprite commits a negative (exclude) point',
      handler: negativePressHandler,
    },
  ],
  onActivate() {
    useMagicMask().onActivate()
  },
  onDeactivate() {
    useMagicMask().onDeactivate()
  },
}

function positivePressHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  const mm = useMagicMask()
  if (mm.state.value === 'framing') {
    mm.startFrameDrag(ctx.worldPoint)
    return frameDragSession(mm, ctx)
  }
  mm.commitPoint(ctx.worldPoint, 1)
}

function negativePressHandler(ctx: PointerSessionContext): void {
  // Negative points need a live scope; in 'framing' commitPoint's own
  // state guard makes this a no-op.
  useMagicMask().commitPoint(ctx.worldPoint, 0)
}

/**
 * Pulls out the frame. Started over a sprite, a release that never travelled
 * is a click and adopts that sprite as the frame instead.
 */
function frameDragSession(
  mm: ReturnType<typeof useMagicMask>,
  ctx: PointerSessionContext,
): ActivePointerSession {
  const start = { x: ctx.event.clientX, y: ctx.event.clientY }
  let travelled = 0
  return {
    update(event, worldPoint) {
      travelled = Math.max(travelled, Math.hypot(event.clientX - start.x, event.clientY - start.y))
      mm.updateFrameDrag(worldPoint)
    },
    end() {
      if (ctx.targetId && travelled <= CLICK_TRAVEL_PX) mm.adoptSprite(ctx.targetId)
      else mm.placeFrame()
    },
  }
}
