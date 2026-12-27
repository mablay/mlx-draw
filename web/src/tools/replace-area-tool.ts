// tools/replace-area-tool.ts
//
// The pointer while the Generate tool edits a Replace area
// (@doc docs/frontend/replace-area.md#selecting-an-area). The Generate tool
// hands its plain and alt presses here while one sprite's area is edited:
//
//  - Brush: a press on the sprite paints area (or erases it); alt-drag
//    adjusts the brush size.
//  - Object: a click adds the object under the pointer, an alt-click takes
//    it out.
//  - A click beside the sprite selects the sprite under it, or clears the
//    selection over empty canvas, as a click does everywhere else.

import type Konva from 'konva'
import { useAreaBrush } from '@/composables/useAreaBrush'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useObjectPick } from '@/composables/useObjectPick'
import { usePointerSession } from '@/composables/usePointerSession'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { screenToWorld, worldToLocal } from '@/tools/brush-coords'
import { resolveBrushHover, type BrushHover } from '@/tools/brush-hover'
import { walkUpForSpriteId } from '@/tools/sprite-node'
import type { BrushSettings } from '@/types/brush'
import type { Vector2 } from '@/types/canvas'
import type { ActivePointerSession, PointerHandler, PointerSessionContext } from '@/types/tool'

/** Screen travel up to which a press counts as a click. */
const CLICK_TRAVEL_PX = 4

/** Where a pointer lands on the edited sprite. */
export interface AreaHover extends BrushHover {
  /** The pointer is on the sprite's rect. */
  inside: boolean
  /** A brush press here paints: on the rect, or on empty canvas with the dab reaching it. */
  paints: boolean
}

/** The edited sprite under (or beside) a container-relative screen point, or null. */
export function resolveAreaHover(
  stage: Konva.Stage,
  screen: Vector2,
  settings: BrushSettings,
): AreaHover | null {
  const editing = useReplaceArea().editing.value
  if (!editing) return null
  const hover = resolveBrushHover(
    stage,
    screen,
    useDocumentReader().sprites.value,
    new Set([editing.id]),
    'mask-reveal',
    settings,
  )
  if (!hover) return null
  const { local, radius } = hover
  const { width, height } = hover.sprite.content
  const dx = Math.max(0, -local.x, local.x - width)
  const dy = Math.max(0, -local.y, local.y - height)
  const inside = dx === 0 && dy === 0
  const paints =
    inside ||
    (Math.hypot(dx, dy) < radius && walkUpForSpriteId(stage.getIntersection(screen)) === null)
  return { ...hover, inside, paints }
}

function hoverOf({ event, stage }: PointerSessionContext): AreaHover | null {
  const rect = stage.container().getBoundingClientRect()
  const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top }
  return resolveAreaHover(stage, screen, useUiPrefs().lastBrushSettings.value)
}

/**
 * A plain press while an area is edited. `selectSprite` is the select tool's
 * click handler, for a click on another sprite.
 */
export function areaPress(
  ctx: PointerSessionContext,
  selectSprite: PointerHandler | undefined,
): ActivePointerSession {
  const hover = hoverOf(ctx)
  const brushes = useUiPrefs().replaceAreaTool.value === 'brush'
  if (hover && brushes && hover.paints) return strokeSession(ctx, hover)
  if (hover?.inside) return clickSession(ctx, () => pickAt(hover, 'add'))
  return clickSession(ctx, () => {
    if (ctx.targetId) selectSprite?.(ctx)?.end()
    else useSessionState().clearSelection()
  })
}

/** An alt press while an area is edited: the brush size gesture, or taking an object out. */
export function areaAltPress(ctx: PointerSessionContext): ActivePointerSession | void {
  if (useUiPrefs().replaceAreaTool.value === 'brush') {
    const gesture = usePointerSession()
    gesture.begin(ctx.event, useUiPrefs().lastBrushSettings.value.sizeRatio)
    return { update: (event) => gesture.update(event), end: () => gesture.end() }
  }
  const hover = hoverOf(ctx)
  if (hover?.inside) return clickSession(ctx, () => pickAt(hover, 'subtract'))
}

/** Drops a running stroke or size gesture. */
export function cancelAreaPress(): void {
  useAreaBrush().cancel()
  usePointerSession().end()
}

function pickAt({ sprite, local }: AreaHover, mode: 'add' | 'subtract'): void {
  void useObjectPick().pick(sprite, local, mode)
}

function strokeSession(ctx: PointerSessionContext, hover: AreaHover): ActivePointerSession {
  const brush = useAreaBrush()
  brush.begin(hover.sprite, hover.local)
  return {
    update(event) {
      const rect = ctx.stage.container().getBoundingClientRect()
      // Coalesced events keep a fast stroke on the pointer's path.
      const coalesced = event.getCoalescedEvents?.() ?? []
      brush.addPoints(
        (coalesced.length > 0 ? coalesced : [event]).map((e) =>
          worldToLocal(
            hover.node,
            screenToWorld(ctx.stage, { x: e.clientX - rect.left, y: e.clientY - rect.top }),
          ),
        ),
      )
    },
    end: () => brush.end(),
  }
}

/** Runs `onClick` on release, unless the pointer travelled. */
function clickSession(ctx: PointerSessionContext, onClick: () => void): ActivePointerSession {
  const { clientX, clientY } = ctx.event
  let travelled = 0
  return {
    update(event) {
      travelled = Math.max(travelled, Math.hypot(event.clientX - clientX, event.clientY - clientY))
    },
    end() {
      if (travelled <= CLICK_TRAVEL_PX) onClick()
    },
  }
}
