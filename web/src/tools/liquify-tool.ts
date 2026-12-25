// tools/liquify-tool.ts
//
// Liquify tool (@doc docs/liquify.md): the pointer surface that feeds the
// session in composables/useLiquify. The session decides what a press does
// from its state, so the bindings stay a compact table.
//
// Gesture map (the trackpad pan and pinch stay the global canvas defaults):
//  - drag      'framing': pulls out the rect the session liquifies;
//              'editing': paints a stroke in the current brush mode.
//  - alt-drag  'editing': paints a stroke with the mode reversed (bloat ↔
//              pucker, clockwise ↔ counter-clockwise twirl).
// One plain binding carries both plain gestures: the dispatcher's drag alias
// matches the press, so the state check inside the handler is the only
// reliable discriminator (as in the Magic Mask tool).

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { useLiquify } from '@/composables/useLiquify'

export const liquifyTool: Tool = {
  id: 'liquify',
  bindings: [
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'liquify-stroke',
      description: 'Drag to liquify; with nothing selected, the first drag places the rect',
      handler: plainHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'liquify-stroke',
      description: 'Drag to liquify; with nothing selected, the first drag places the rect',
      handler: plainHandler,
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['alt'],
      session: 'liquify-stroke',
      description: 'Alt+drag to liquify with the mode reversed',
      handler: reversedHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['alt'],
      session: 'liquify-stroke',
      description: 'Alt+drag to liquify with the mode reversed',
      handler: reversedHandler,
    },
  ],
  onActivate() {
    useLiquify().onActivate()
  },
  onDeactivate() {
    useLiquify().onDeactivate()
  },
}

function plainHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  const liquify = useLiquify()
  if (liquify.state.value === 'framing') {
    liquify.startFrameDrag(ctx.worldPoint)
    return {
      update(_event, worldPoint) {
        liquify.updateFrameDrag(worldPoint)
      },
      end() {
        liquify.placeFrame()
      },
    }
  }
  return strokeSession(ctx, false)
}

function reversedHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  return strokeSession(ctx, true)
}

function strokeSession(ctx: PointerSessionContext, reversed: boolean): ActivePointerSession | void {
  const liquify = useLiquify()
  if (liquify.state.value !== 'editing') return
  liquify.beginStroke(ctx.worldPoint, reversed)
  return {
    update(_event, worldPoint) {
      liquify.moveStroke(worldPoint)
    },
    end() {
      liquify.endStroke()
    },
  }
}
