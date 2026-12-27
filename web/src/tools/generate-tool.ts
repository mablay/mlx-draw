// tools/generate-tool.ts
//
// Generate tool: the Generation Panel is visible exactly while this tool is
// active. The pointer surface is the select tool's — clicking or marqueeing a
// sprite selects it, and the panel then shows its form. With nothing selected
// the panel asks for a sprite, and a drag on the canvas instead places a new
// empty sprite over the dragged rect and selects it, so there is something to
// generate into. In Replace mode with one sprite selected, plain and alt
// presses edit that sprite's area instead (tools/replace-area-tool.ts). The
// tool owns no session; switching to any other tool hides the panel.

import type {
  ActivePointerSession,
  PointerHandler,
  PointerSessionContext,
  Tool,
} from '@/types/tool'
import { useEmptySpriteBbox } from '@/composables/useEmptySpriteBbox'
import { useSessionState } from '@/composables/useSessionState'
import { placeEmptySpriteFromBbox } from './empty-sprite-tool'
import { selectTool } from './select-tool'
import { areaAltPress, areaPress, cancelAreaPress } from './replace-area-tool'
import { useReplaceArea } from '@/composables/useReplaceArea'
import type { PointerTarget } from '@/types/pointer-bindings'

const CLICK_TRAVEL_PX = 4

type SelectBinding = (typeof selectTool.bindings)[number]
const isPlainCanvasDrag = (b: SelectBinding): boolean =>
  b.target === 'canvas' && b.event === 'drag' && b.modifiers.length === 0
const isPlainSpriteClick = (b: SelectBinding): boolean =>
  b.target === 'sprite' && b.event === 'click' && b.modifiers.length === 0
const isAltDrag = (b: SelectBinding): boolean =>
  b.event === 'drag' && b.modifiers.length === 1 && b.modifiers[0] === 'alt'
const selectMarquee = selectTool.bindings.find(isPlainCanvasDrag)
const selectSpriteClick = selectTool.bindings.find(isPlainSpriteClick)

export const generateTool: Tool = {
  id: 'generate',
  bindings: [
    ...selectTool.bindings.filter(
      (b) => !isPlainCanvasDrag(b) && !isPlainSpriteClick(b) && !isAltDrag(b),
    ),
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
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['alt'],
      session: 'replace-area',
      description:
        'Alt+drag or click on a sprite: while a Replace area is edited, adjusts the brush size or takes the object out; otherwise removes from the selection',
      handler: altHandler('sprite'),
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['alt'],
      session: 'replace-area',
      description:
        'Alt+drag on canvas: while a Replace area is edited, adjusts the brush size; otherwise a subtractive marquee',
      handler: altHandler('canvas'),
    },
  ],
  onActivate() {
    selectTool.onActivate?.()
  },
  onDeactivate() {
    selectTool.onDeactivate?.()
    cancelAreaPress()
    useEmptySpriteBbox().clear()
  },
}

function altHandler(target: PointerTarget): PointerHandler {
  const select = selectTool.bindings.find((b) => isAltDrag(b) && b.target === target)
  return (ctx) =>
    useReplaceArea().editing.value ? areaAltPress(ctx) : select?.handler(ctx, ctx.modifiers)
}

function canvasDragHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  if (useReplaceArea().editing.value) return areaPress(ctx, selectSpriteClick?.handler)
  if (useSessionState().selectedSpriteIds.value.size > 0) return selectMarquee?.handler(ctx)
  return bboxSession(ctx, false)
}

function spriteDragHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  if (useReplaceArea().editing.value) return areaPress(ctx, selectSpriteClick?.handler)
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
