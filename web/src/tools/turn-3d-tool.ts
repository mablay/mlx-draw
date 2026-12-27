// tools/turn-3d-tool.ts
//
// 3D Turn tool (@doc docs/turn-3d.md): the pointer surface that feeds the
// session in composables/useTurn3d. The session decides what a press does
// from its state — pointer events before the mesh exists, or while it
// applies, are ignored — so the bindings stay a compact table.
//
// Gesture map (the trackpad pan and pinch stay the global canvas defaults):
//  - drag        orbit about the pivot, as if a camera circled the object:
//                horizontal travel turns it, vertical travel tilts it, and
//                returning to the press point returns to the starting pose. A
//                press that travels less than a click sets the pivot to the
//                surface point under the cursor. A plain `drag` binding also
//                matches the press that begins the gesture (see
//                useToolDispatch), so click versus drag is decided at
//                release, like the select tool does.
//  - shift-drag  roll within the screen plane, following the cursor's angle
//                around the pivot marker.
//  - alt-drag    move in the screen plane.
// Backspace, Enter and Escape are session hotkeys (hotkeys/registry.ts).

import type { ActivePointerSession, PointerSessionContext, Tool } from '@/types/tool'
import { useTurn3d } from '@/composables/useTurn3d'

/** A press that travels no further than this (screen pixels) is a click. */
const CLICK_TRAVEL_PX = 3

export const turn3dTool: Tool = {
  id: 'turn-3d',
  bindings: [
    {
      target: 'canvas',
      event: 'drag',
      modifiers: [],
      session: 'turn-3d-orbit',
      description: 'Drag to orbit the sprite about its pivot; a click sets the pivot',
      handler: orbitHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: [],
      session: 'turn-3d-orbit',
      description: 'Drag to orbit the sprite about its pivot; a click sets the pivot',
      handler: orbitHandler,
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['shift'],
      session: 'turn-3d-roll',
      description: 'Shift+drag to roll the sprite within the screen plane',
      handler: rollHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['shift'],
      session: 'turn-3d-roll',
      description: 'Shift+drag to roll the sprite within the screen plane',
      handler: rollHandler,
    },
    {
      target: 'canvas',
      event: 'drag',
      modifiers: ['alt'],
      session: 'turn-3d-move',
      description: 'Alt+drag to move the sprite within the screen plane',
      handler: moveHandler,
    },
    {
      target: 'sprite',
      event: 'drag',
      modifiers: ['alt'],
      session: 'turn-3d-move',
      description: 'Alt+drag to move the sprite within the screen plane',
      handler: moveHandler,
    },
  ],
  onActivate() {
    useTurn3d().onActivate()
  },
  onDeactivate() {
    useTurn3d().onDeactivate()
  },
}

function orbitHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  const turn = useTurn3d()
  if (turn.state.value === 'awaiting') return adoptHandler(ctx)
  if (turn.state.value !== 'turning') return
  const start = { x: ctx.event.clientX, y: ctx.event.clientY }
  const orbit = turn.startOrbit()
  let travelled = 0
  return {
    update(event) {
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      travelled = Math.max(travelled, Math.hypot(dx, dy))
      if (travelled > CLICK_TRAVEL_PX) orbit(dx, dy)
    },
    end() {
      if (travelled <= CLICK_TRAVEL_PX) turn.setPivotAtWorld(ctx.worldPoint)
    },
  }
}

/** While awaiting a sprite, a click on one starts the session on it. */
function adoptHandler(ctx: PointerSessionContext): ActivePointerSession {
  const start = { x: ctx.event.clientX, y: ctx.event.clientY }
  let travelled = 0
  return {
    update(event) {
      travelled = Math.max(travelled, Math.hypot(event.clientX - start.x, event.clientY - start.y))
    },
    end() {
      if (travelled <= CLICK_TRAVEL_PX && ctx.targetId) useTurn3d().adoptSprite(ctx.targetId)
    },
  }
}

function rollHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  const turn = useTurn3d()
  if (turn.state.value !== 'turning') return
  const pivot = turn.pivotWorld()
  if (!pivot) return
  let previous = Math.atan2(ctx.worldPoint.y - pivot.y, ctx.worldPoint.x - pivot.x)
  return {
    update(_event, worldPoint) {
      const angle = Math.atan2(worldPoint.y - pivot.y, worldPoint.x - pivot.x)
      let delta = angle - previous
      if (delta > Math.PI) delta -= 2 * Math.PI
      if (delta < -Math.PI) delta += 2 * Math.PI
      previous = angle
      // World y points down, so a positive screen angle is clockwise.
      turn.rollBy(-delta)
    },
    end() {},
  }
}

function moveHandler(ctx: PointerSessionContext): ActivePointerSession | void {
  const turn = useTurn3d()
  if (turn.state.value !== 'turning') return
  let last = ctx.worldPoint
  return {
    update(_event, worldPoint) {
      turn.moveBy(worldPoint.x - last.x, worldPoint.y - last.y)
      last = worldPoint
    },
    end() {},
  }
}
