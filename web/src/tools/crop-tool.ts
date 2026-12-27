// tools/crop-tool.ts
//
// Crop tool (@doc docs/frontend/crop.md). The frame's handles take their own
// presses before any tool sees them, so all that is left here is the click
// that picks a sprite while none is being cropped. A press anywhere else
// does nothing: it must not change the selection and lose the frame.

import type { PointerSessionContext, Tool } from '@/types/tool'
import { useCrop } from '@/composables/useCrop'

export const cropTool: Tool = {
  id: 'crop',
  bindings: [
    {
      target: 'sprite',
      event: 'click',
      modifiers: [],
      session: 'crop-pick',
      description: 'Click a sprite to crop it, while none is being cropped',
      handler: pickHandler,
    },
  ],
  onDeactivate() {
    useCrop().reset()
  },
}

function pickHandler(ctx: PointerSessionContext): void {
  if (ctx.targetId) useCrop().pick(ctx.targetId)
}
