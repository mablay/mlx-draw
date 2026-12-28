// tools/empty-sprite-tool.ts
//
// Drag on the canvas (including over an existing sprite) to place a new
// fully-transparent CanvasSprite at the bbox. The newly-created sprite is
// idle (no generation job), provenance null (hand-authored, not generated), and
// ready to be painted on by the brush tool — without being clipped to any one
// existing sprite's bounds.

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { bboxSize, useEmptySpriteBbox } from '@/composables/useEmptySpriteBbox'
import { useSessionState } from '@/composables/useSessionState'
import { isDragTooSmall } from '@/composables/useViewport'
import { dispatchAction } from '@/application/actions'

export const emptySpriteTool: Tool = {
  id: 'empty-sprite',
  bindings: [
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'draw-empty-sprite-bbox',
      description: 'Drag on canvas to place a new empty (paintable) sprite',
      handler: drawEmptySpriteBboxHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'draw-empty-sprite-bbox',
      description: 'Drag starting over a sprite to place a new empty (paintable) sprite',
      handler: drawEmptySpriteBboxHandler,
    },
  ],
  onActivate() {
    useSessionState().clearSelection()
  },
  onDeactivate() {
    useEmptySpriteBbox().clear()
  },
}

function drawEmptySpriteBboxHandler(ctx: PointerSessionContext): ActivePointerSession {
  const bbox = useEmptySpriteBbox()
  bbox.start(ctx.worldPoint)

  return {
    update(_event, worldPoint) {
      bbox.update(worldPoint)
    },
    end() {
      if (placeEmptySpriteFromBbox()) useSessionState().setActiveTool('select')
    },
  }
}

/**
 * Turns the dragged bbox into a new empty sprite and clears the bbox. The
 * intent resolves through the action registry (it derives the native size
 * and placement, commits the command, and its exec-time selection policy
 * selects the sprite). False when the drag was too small on screen to place
 * anything, whatever it covers in world units at the current zoom.
 */
export function placeEmptySpriteFromBbox(): boolean {
  const bbox = useEmptySpriteBbox()
  const rect = bbox.rect.value
  bbox.clear()
  if (!rect) return false

  const { width, height } = bboxSize(rect)
  if (isDragTooSmall(width, height)) return false

  const x = Math.min(rect.start.x, rect.current.x)
  const y = Math.min(rect.start.y, rect.current.y)
  void dispatchAction({ type: 'sprite-create-empty', x, y, width, height })
  return true
}
