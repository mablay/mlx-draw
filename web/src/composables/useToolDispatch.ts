// composables/useToolDispatch.ts
//
// Routes pointer events from the stage into the active tool's binding
// handler. Subscribes to activeTool changes and runs the previous tool's
// onDeactivate then the next tool's onActivate. The in-flight
// ActivePointerSession returned by a binding's handler is held here until
// its end() fires.

import { reactive, watch } from 'vue'
import type Konva from 'konva'
import {
  modifiersFromEvent,
  sameModifiers,
  type PointerEventKind,
  type PointerTarget,
} from '@/types/pointer-bindings'
import type {
  ActivePointerSession,
  PointerHandler,
  PointerSessionContext,
  ToolId,
} from '@/types/tool'
import { useSessionState } from './useSessionState'
import { toolRegistry } from '@/tools/registry'
import { walkUpForSpriteId } from '@/tools/sprite-node'

interface State {
  pointerTarget: PointerTarget
  active: ActivePointerSession | null
}

const state = reactive<State>({ pointerTarget: 'canvas', active: null })

const sessionState = useSessionState()

watch(
  () => sessionState.activeTool.value,
  (nextId, prevId) => {
    if (prevId && prevId !== nextId) {
      toolRegistry[prevId].onDeactivate?.()
    }
    toolRegistry[nextId].onActivate?.()
  },
  { immediate: true },
)

function nodeNameStartsWith(node: Konva.Node, prefix: string): boolean {
  const name = node.name()
  return typeof name === 'string' && name.startsWith(prefix)
}

function screenPointFromEvent(stage: Konva.Stage, event: PointerEvent): { x: number; y: number } {
  const rect = stage.container().getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function worldPointFromScreen(
  stage: Konva.Stage,
  screen: { x: number; y: number },
): { x: number; y: number } {
  const transform = stage.getAbsoluteTransform().copy().invert()
  return transform.point(screen)
}

function resolveTarget(stage: Konva.Stage, screen: { x: number; y: number }): PointerTarget {
  const node = stage.getIntersection(screen)
  if (!node) return 'canvas'
  let cur: Konva.Node | null = node
  while (cur) {
    if (nodeNameStartsWith(cur, 'sprite-')) return 'sprite'
    if (nodeNameStartsWith(cur, 'anchor-')) return 'selection-handle'
    cur = cur.getParent()
  }
  return 'canvas'
}

function pickEventKind(event: PointerEvent): PointerEventKind {
  const t = event.type
  if (t === 'pointerdown' || t === 'pointerup') {
    return 'click'
  }
  return 'drag'
}

function findHandler(ctx: PointerSessionContext, toolId: ToolId): PointerHandler | null {
  const tool = toolRegistry[toolId]
  for (const binding of tool.bindings) {
    if (binding.target !== ctx.target) continue
    // A `drag` binding matches both the drag-begin pointerdown and the
    // pointermove events that follow it — the binding owns the whole
    // pointerdown→pointerup session, with pointermove routed via the
    // returned ActivePointerSession.update. This alias also fixes the
    // pre-existing marquee-select binding (event: 'drag') which otherwise
    // never fires on pointerdown.
    const eventMatches =
      binding.event === ctx.kind || (binding.event === 'drag' && ctx.kind === 'click')
    if (!eventMatches) continue
    if (!sameModifiers(binding.modifiers, ctx.modifiers)) continue
    return binding.handler
  }
  return null
}

export function useToolDispatch() {
  /** so far the target argument is always null.
   * If that won't change we can remove it
   * and rely on `resolveTarget`. */
  function dispatch(target: PointerTarget | null, event: PointerEvent, stage: Konva.Stage): void {
    state.active?.end()
    state.active = null

    const screen = screenPointFromEvent(stage, event)
    const resolvedTarget = target ?? resolveTarget(stage, screen)
    state.pointerTarget = resolvedTarget
    const eventKind = pickEventKind(event)
    const modifiers = modifiersFromEvent(event)
    const targetNode = stage.getIntersection(screen)
    const targetIdStr = walkUpForSpriteId(targetNode)
    const worldPoint = worldPointFromScreen(stage, screen)
    const ctx: PointerSessionContext = {
      event,
      kind: eventKind,
      target: resolvedTarget,
      modifiers,
      targetId: targetIdStr as PointerSessionContext['targetId'],
      worldPoint,
      stage,
    }
    const handler = findHandler(ctx, sessionState.activeTool.value)
    if (!handler) return
    const started = handler(ctx, modifiers, resolvedTarget)
    if (started) state.active = started
  }

  function update(event: PointerEvent, stage: Konva.Stage): void {
    if (!state.active) return
    const screen = screenPointFromEvent(stage, event)
    const worldPoint = worldPointFromScreen(stage, screen)
    state.active.update(event, worldPoint)
  }

  function end(): void {
    state.active?.end()
    state.active = null
  }

  function pointerTarget(): PointerTarget {
    return state.pointerTarget
  }

  function hasActiveSession(): boolean {
    return state.active !== null
  }

  return { dispatch, update, end, pointerTarget, hasActiveSession }
}
