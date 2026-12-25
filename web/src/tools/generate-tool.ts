// tools/generate-tool.ts
//
// Generate tool: the Generation Panel is visible exactly while this tool is
// active. The pointer surface is the select tool's — clicking or marqueeing a
// sprite selects it, and the panel then shows its form. With nothing selected
// the panel asks for a sprite, and a drag on the canvas instead places a new
// empty sprite over the dragged rect and selects it, so there is something to
// generate into. The tool owns no session; switching to any other tool hides
// the panel.

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { useEmptySpriteBbox } from '@/composables/useEmptySpriteBbox'
import { useSessionState } from '@/composables/useSessionState'
import { placeEmptySpriteFromBbox } from './empty-sprite-tool'
import { selectTool } from './select-tool'

const CLICK_TRAVEL_PX = 4

type SelectBinding = (typeof selectTool.bindings)[number]
const isPlainCanvasDrag = (b: SelectBinding): boolean =>
  b.target === 'canvas' && b.event === 'drag' && b.modifiers.length === 0
const isPlainSpriteClick = (b: SelectBinding): boolean =>
  b.target === 'sprite' && b.event === 'click' && b.modifiers.length === 0
const selectMarquee = selectTool.bindings.find(isPlainCanvasDrag)
const selectSpriteClick = selectTool.bindings.find(isPlainSpriteClick)

export const generateTool: Tool = {
  id: 'generate',
  bindings: [
    ...selectTool.bindings.filter((b) => !isPlainCanvasDrag(b) && !isPlainSpriteClick(b)),
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'draw-empty-sprite-bbox',
      description:
        'Drag starting over a sprite: with nothing selected places a new empty sprite to generate into, a click selects the sprite; otherwise select and move',
      handler: spriteDragHandler,
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'draw-empty-sprite-bbox',
      description:
        'Drag on canvas: with nothing selected places a new empty sprite to generate into; otherwise a replace marquee',
      handler: canvasDragHandler,
    },
  ],
  onActivate() {
    selectTool.onActivate?.()
  },
  onDeactivate() {
    selectTool.onDeactivate?.()
    useEmptySpriteBbox().clear()
  },
}

function canvasDragHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  if (useSessionState().selectedSpriteIds.value.size > 0) return selectMarquee?.handler(ctx)
  return bboxSession(ctx, false)
}

function spriteDragHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  if (useSessionState().selectedSpriteIds.value.size > 0) return selectSpriteClick?.handler(ctx)
  return bboxSession(ctx, true)
}

/**
 * Drags out the empty sprite's rect. Started over a sprite, a release that
 * never travelled is a click and selects that sprite instead, as the select
 * tool would.
 */
function bboxSession(ctx: PointerSessionContext, overSprite: boolean): ActivePointerSession {
  const bbox = useEmptySpriteBbox()
  const start = { x: ctx.event.clientX, y: ctx.event.clientY }
  let travelled = 0
  bbox.start(ctx.worldPoint)
  return {
    update(event, worldPoint) {
      travelled = Math.max(travelled, Math.hypot(event.clientX - start.x, event.clientY - start.y))
      bbox.update(worldPoint)
    },
    end() {
      if (overSprite && travelled <= CLICK_TRAVEL_PX) {
        bbox.clear()
        selectSpriteClick?.handler(ctx)?.end()
        return
      }
      placeEmptySpriteFromBbox()
    },
  }
}
