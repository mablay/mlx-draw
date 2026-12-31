// tools/select-tool.ts
//
// Select tool.
//  - bindings: plain/cmd/ctrl sprite-click (select + maybe drag-move),
//    shift/alt sprite-drag (each also with cmd) and canvas-drag marquees,
//    and the plain canvas drag replace-marquee. There are no shift/alt
//    click bindings: a drag binding also matches the pointerdown that
//    begins the gesture (see useToolDispatch's drag alias), so shift/alt
//    pointerdowns are owned by the marquee bindings — click-vs-drag (and
//    the target add/remove) is decided at pointer up.
//  - group-aware click semantics: clicking a member of a collapsed group
//    selects all members (pointerdown, so the drag that follows moves the
//    whole block); ctrl+click always selects the individual and expands its
//    group in the panel. Only selection reads collapse state —
//    hit-testing, tools, and the marquee never consult it.
//  - cmd+click selects the sprite and every sprite fully inside it, ignoring
//    group blocks; cmd+shift+click adds them, cmd+alt+click removes them.
//  - a double click on a text box opens it in the text tool and focuses the
//    Text panel's field (the text tool reuses this click handler).
//  - click-vs-drag is decided inside each session via screen-space pointer
//    travel (CLICK_TRAVEL_EPSILON_PX): a release within ~4 screen px of
//    the pointerdown is a click. Computed in client/screen coordinates —
//    the canvas can be zoomed a billion-fold, so a world-space threshold would
//    be meaningless. A drag that travels away and returns to start also
//    counts as a click (final-location rule).
//  - one command kind: transformSprites, produced by:
//      * the OverlayLayer's transformstart/transformend listeners for
//        scale/rotate (the Transformer mutates nodes directly, so the
//        handler just keeps the existing single-session decision semantics
//        and lets the Transformer take over the drag).
//      * the sprite-click binding here for plain translation: a click on
//        a sprite also starts a drag-tracking session, so click-and-drag
//        moves the selection. If the session ends as a click (≤4px
//        travel), the micro-nudge is reverted and the selection collapses
//        to the clicked sprite; if it ends as a drag, the before/after
//        transforms are pushed as one command (an unchanged transform is
//        filtered, so a net-zero drag pushes nothing).
//  - marquee modes: every *selecting* marquee (plain replace drag and
//    shift+drag) captures only sprites fully *enclosed* by the rect — at
//    high zoom a huge background sprite would otherwise intersect any
//    marquee and dominate the selection. alt+drag is the opposite: it
//    removes everything *intersecting*. Nothing is decided at pointerdown:
//    the pointerdown never changes the selection, and the click-vs-drag
//    decision at pointer up picks the semantics — a click replaces the
//    selection with nothing (clear), adds the clicked sprite, or removes
//    it (with cmd: together with the sprites inside it); a drag applies
//    the marquee (enclose for select, intersect for remove).
//  - selection changes are pure UI state — no commands pushed for any
//    select/marquee/clear behavior (see @doc docs/commands.md).
//  - onActivate / onDeactivate bookkeeping for the marquee.

import type Konva from 'konva'
import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import type { ModifierKey } from '@/types/pointer-bindings'
import type { SpriteId, Transform } from '@/types/canvas'
import { useSessionState } from '@/composables/useSessionState'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useGroupCollapse } from '@/composables/useGroupCollapse'
import { useMarquee, hitTestSprites } from '@/composables/useMarquee'
import { snapshotTransform, spritesInside, type TransformSnapshot } from '@/canvas/geometry'
import { dispatchAction } from '@/application/actions'
import { isTextSprite } from '@/canvas/document'
import { useTextEditRequest } from '@/composables/useTextEditRequest'

function findSpriteGroup(stage: Konva.Stage, id: SpriteId): Konva.Group | null {
  return stage.findOne<Konva.Group>(`.sprite-${id}`) ?? null
}

interface DragEntry {
  id: SpriteId
  node: Konva.Node
  before: Transform
}

/**
 * Max pointer travel (screen px, Euclidean, pointerdown → release) that
 * still counts as a click rather than a drag. Screen-space on purpose:
 * never threshold in world units, the viewport can be zoomed a billion-fold.
 */
const CLICK_TRAVEL_EPSILON_PX = 4

interface PointerTravel {
  track(event: PointerEvent): void
  screenTravel(): number
  isClick(): boolean
}

/** Tracks screen-space pointer travel for one pointer session. `update()`
 * may never fire (plain click) — travel then stays 0. */
function startPointerTravel(ctx: PointerSessionContext): PointerTravel {
  const startClient = { x: ctx.event.clientX, y: ctx.event.clientY }
  let lastClient = { ...startClient }
  return {
    track(event) {
      lastClient = { x: event.clientX, y: event.clientY }
    },
    screenTravel() {
      return Math.hypot(lastClient.x - startClient.x, lastClient.y - startClient.y)
    },
    isClick() {
      return this.screenTravel() <= CLICK_TRAVEL_EPSILON_PX
    },
  }
}

export const selectTool: Tool = {
  id: 'select',
  bindings: [
    {
      target: 'sprite',
      event: 'click',
      modifiers: [],
      session: 'select-and-maybe-drag',
      description:
        'Click a sprite to select it (collapse on release if the pointer never traveled); click-drag to move the selection; a collapsed group member selects its whole group',
      handler: spriteClickHandler,
    },
    {
      target: 'sprite',
      event: 'click',
      modifiers: ['meta'],
      session: 'select-and-maybe-drag',
      description:
        'Cmd+click a sprite selects it and every sprite fully inside it, and expands its group in the panel; click-drag moves them together',
      handler: spriteClickHandler,
    },
    {
      target: 'sprite',
      event: 'click',
      modifiers: ['ctrl'],
      session: 'select-and-maybe-drag',
      description: 'Ctrl+click a sprite selects the individual and expands its group in the panel',
      handler: spriteClickHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['shift'],
      session: 'marquee-add',
      description:
        'Shift+pointerdown/drag on a sprite: release after a click adds it; a drag marquees and adds fully enclosed sprites',
      handler: (ctx) => marqueeBinding(ctx, 'add'),
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['alt'],
      session: 'marquee-remove',
      description:
        'Alt+pointerdown/drag on a sprite: release after a click removes it; a drag marquees and removes intersecting sprites',
      handler: (ctx) => marqueeBinding(ctx, 'remove'),
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['meta', 'shift'],
      session: 'marquee-add',
      description:
        'Cmd+shift+click a sprite adds it and every sprite fully inside it; a drag is the shift marquee',
      handler: (ctx) => marqueeBinding(ctx, 'add', true),
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['meta', 'alt'],
      session: 'marquee-remove',
      description:
        'Cmd+alt+click a sprite removes it and every sprite fully inside it; a drag is the alt marquee',
      handler: (ctx) => marqueeBinding(ctx, 'remove', true),
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'marquee-select',
      description:
        'Drag on canvas: replace marquee capturing only fully enclosed sprites (intersect would let huge zoomed-in background sprites dominate); a zero-travel release is a plain clear click',
      handler: (ctx) => marqueeBinding(ctx, 'replace'),
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['shift'],
      session: 'marquee-add',
      description: 'Shift+drag on canvas: additive marquee that adds fully enclosed sprites',
      handler: (ctx) => marqueeBinding(ctx, 'add'),
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['alt'],
      session: 'marquee-remove',
      description: 'Alt+drag on canvas: subtractive marquee that removes intersecting sprites',
      handler: (ctx) => marqueeBinding(ctx, 'remove'),
    },
  ],
  onActivate() {
    useMarquee().clear()
  },
  onDeactivate() {
    useMarquee().clear()
  },
}

/** Two clicks on the same sprite within this many ms are a double click. */
const DOUBLE_CLICK_MS = 400
let lastClick: { id: SpriteId; at: number } | null = null

/**
 * Whether this click on a text box follows a click on the same box closely
 * enough to be a double click — which opens it in the text tool with the
 * Text panel's field focused (@doc docs/frontend/text-boxes.md#the-text-tool).
 */
function isDoubleClickOnText(id: SpriteId): boolean {
  const now = performance.now()
  const double = lastClick !== null && lastClick.id === id && now - lastClick.at <= DOUBLE_CLICK_MS
  lastClick = double ? null : { id, at: now }
  const sprite = useDocumentReader().sprites.value.find((o) => o.id === id)
  return double && sprite !== undefined && isTextSprite(sprite)
}

/** The sprite and every sprite fully inside it. */
function withSpritesInside(id: SpriteId): SpriteId[] {
  const sprites = useDocumentReader().sprites.value
  const container = sprites.find((sprite) => sprite.id === id)
  return container ? [id, ...spritesInside(container, sprites)] : [id]
}

export function spriteClickHandler(
  ctx: PointerSessionContext,
  modifiers?: readonly ModifierKey[],
): ActivePointerSession | void {
  const session = useSessionState()
  const doc = useDocumentReader()
  const collapse = useGroupCollapse()
  const targetId = ctx.targetId
  if (!targetId) return

  // cmd selects the sprite with everything inside it, ctrl the individual.
  // Both ignore the group block and expand the group in the panel (at end()
  // below), so the clicked sprite's row shows.
  const cmd = modifiers?.includes('meta') === true
  const ignoresGroup = cmd || modifiers?.includes('ctrl') === true

  // Group semantics: a click on a member of a collapsed group selects all
  // members — at pointerdown, so the drag that follows moves the whole
  // block through the existing multi-sprite drag path. Expanded groups and
  // loose sprites keep the plain individual selection.
  const group = doc.findGroupOf(targetId) ?? null
  const collapsedGroup = !ignoresGroup && group && collapse.isCollapsed(group.id) ? group : null
  const clickSelection = collapsedGroup
    ? [...collapsedGroup.spriteIds]
    : cmd
      ? withSpritesInside(targetId)
      : [targetId]

  // Selecting keeps an existing multi-selection intact so the drag that
  // follows can move it all; the collapse to the click semantics happens
  // at end() if it was a click.
  if (!session.selectedSpriteIds.value.has(targetId)) {
    session.replaceSelection(clickSelection)
  }

  const travel = startPointerTravel(ctx)

  const movingIds = Array.from(session.selectedSpriteIds.value)
  if (movingIds.length === 0) return

  const stage = ctx.stage
  const entries: DragEntry[] = []
  for (const id of movingIds) {
    const node = findSpriteGroup(stage, id)
    if (!node) continue
    entries.push({ id, node, before: snapshotTransform(node) })
  }
  if (entries.length === 0) return

  const startWorld = ctx.worldPoint

  return {
    update(event, worldPoint) {
      travel.track(event)
      const dx = worldPoint.x - startWorld.x
      const dy = worldPoint.y - startWorld.y
      for (const entry of entries) {
        entry.node.x(entry.before.x + dx)
        entry.node.y(entry.before.y + dy)
      }
    },
    end() {
      if (travel.isClick()) {
        // A click (including a drag that returned to start): revert any
        // sub-threshold jitter the move applied, apply the click selection
        // semantics, push no command.
        for (const entry of entries) {
          entry.node.x(entry.before.x)
          entry.node.y(entry.before.y)
        }
        session.replaceSelection(clickSelection)
        if (ignoresGroup) {
          if (group) collapse.expand(group.id)
        } else if (!collapsedGroup && isDoubleClickOnText(targetId)) {
          if (session.activeTool.value !== 'text') session.setActiveTool('text')
          useTextEditRequest().requestTextEdit(targetId)
        }
        return
      }
      // The unchanged-transform filter makes a net-zero drag a no-op.
      const updates: TransformSnapshot[] = entries.map((entry) => ({
        spriteId: entry.id,
        before: entry.before,
        after: snapshotTransform(entry.node),
      }))
      void dispatchAction({ type: 'sprite-transform', updates })
    },
  }
}

type MarqueeMode = 'replace' | 'add' | 'remove'

/** `withInside`: a click takes the sprites fully inside the clicked one along. */
function marqueeBinding(
  ctx: PointerSessionContext,
  mode: MarqueeMode,
  withInside = false,
): ActivePointerSession {
  const session = useSessionState()
  const doc = useDocumentReader()
  const marquee = useMarquee()
  const travel = startPointerTravel(ctx)

  marquee.start(ctx.worldPoint)

  return {
    update(event, worldPoint) {
      travel.track(event)
      marquee.update(worldPoint)
    },
    end() {
      const rect = marquee.rect.value
      marquee.clear()
      // Click-vs-drag (and therefore the exact selection semantics) can only
      // be decided at pointer up, once the session is complete. The
      // pointerdown never changes the selection.
      if (!rect) return
      if (travel.isClick()) {
        // Zero-travel release = a click. A degenerate rect is not a marquee.
        const clicked = !ctx.targetId
          ? []
          : withInside
            ? withSpritesInside(ctx.targetId)
            : [ctx.targetId]
        switch (mode) {
          case 'replace':
            session.clearSelection()
            break
          case 'add':
            for (const id of clicked) session.addToSelection(id)
            break
          case 'remove':
            for (const id of clicked) session.removeFromSelection(id)
            break
        }
        return
      }
      switch (mode) {
        case 'replace':
          session.replaceSelection(hitTestSprites(rect, doc.sprites.value, 'enclose'))
          break
        case 'add':
          for (const id of hitTestSprites(rect, doc.sprites.value, 'enclose')) {
            session.addToSelection(id)
          }
          break
        case 'remove':
          for (const id of hitTestSprites(rect, doc.sprites.value, 'intersect')) {
            session.removeFromSelection(id)
          }
          break
      }
    },
  }
}
