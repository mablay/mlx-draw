// tools/text-tool.ts
//
// The text tool (@doc docs/frontend/text-boxes.md#the-text-tool). A drag on
// the canvas, or starting over a sprite that is not a text box, draws a new
// text box; the box takes the last text style and is selected, and the tool
// stays active so the Text panel edits it right away. A press on a text box
// selects it and a drag moves it, as with the select tool. A click on
// anything else clears the selection. Switching away commits the panel's
// pending text draft.

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import type { ModifierKey } from '@/types/pointer-bindings'
import { bboxSize, useEmptySpriteBbox } from '@/composables/useEmptySpriteBbox'
import { useSessionState } from '@/composables/useSessionState'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { commitTextDraft } from '@/composables/useTextDraft'
import { isTextSprite } from '@/canvas/document'
import { dispatchAction } from '@/application/actions'
import { spriteClickHandler } from './select-tool'

/** Pointer travel (screen px) below which a press is a click, not a drag. */
const CLICK_TRAVEL_PX = 4

export const textTool: Tool = {
  id: 'text',
  bindings: [
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'draw-text-box',
      description: 'Drag on the canvas to place a new text box; click to clear the selection',
      handler: drawTextBoxHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'draw-text-box',
      description:
        'Press a text box to select it and drag to move it; drag over any other sprite to place a new text box',
      handler: spriteHandler,
    },
  ],
  onDeactivate() {
    useEmptySpriteBbox().clear()
    void commitTextDraft()
  },
}

function spriteHandler(
  ctx: PointerSessionContext,
  modifiers?: readonly ModifierKey[],
): ActivePointerSession | void {
  const sprite = useDocumentReader().sprites.value.find((o) => o.id === ctx.targetId)
  if (sprite && isTextSprite(sprite)) return spriteClickHandler(ctx, modifiers)
  return drawTextBoxHandler(ctx)
}

function drawTextBoxHandler(ctx: PointerSessionContext): ActivePointerSession {
  const bbox = useEmptySpriteBbox()
  bbox.start(ctx.worldPoint)
  const startClient = { x: ctx.event.clientX, y: ctx.event.clientY }
  let travel = 0
  return {
    update(event, worldPoint) {
      travel = Math.max(
        travel,
        Math.hypot(event.clientX - startClient.x, event.clientY - startClient.y),
      )
      bbox.update(worldPoint)
    },
    end() {
      if (travel <= CLICK_TRAVEL_PX) {
        bbox.clear()
        useSessionState().clearSelection()
        return
      }
      placeTextBoxFromBbox()
    },
  }
}

/** Turns the dragged bbox into a new text box with the last text style. */
function placeTextBoxFromBbox(): void {
  const bbox = useEmptySpriteBbox()
  const rect = bbox.rect.value
  bbox.clear()
  if (!rect) return
  const { width, height } = bboxSize(rect)
  if (width <= 0 || height <= 0) return
  const x = Math.min(rect.start.x, rect.current.x)
  const y = Math.min(rect.start.y, rect.current.y)
  void dispatchAction({
    type: 'text-create',
    x,
    y,
    width,
    height,
    text: { ...useUiPrefs().lastTextStyle.value },
  })
}
