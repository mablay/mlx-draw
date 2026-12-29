// composables/useLiquify.ts
//
// Liquify session state machine (@doc docs/liquify.md). Module-singleton,
// same pattern as useTurn3d and useMagicMask: at most one session, spanning
// the tool's pointer bindings, the transient view, the panel and the hotkeys.
//
// States:
//  - 'idle'     — no session.
//  - 'framing'  — nothing was selected: the next drag pulls out the rect.
//  - 'editing'  — the grid exists over one target raster (the selected
//                 sprite, or the rect's transient frame sprite, filled with
//                 the flattened picture inside it); strokes move vertices
//                 and the view re-renders in place.
//  - 'applying' — the warped rasters are being committed.
//
// The stroke list is the source of truth: every stroke is recorded as plain
// data, and undo, redo and reset replay the strokes up to the cursor from
// the pristine grid. The session itself is never on the command stack —
// only the apply is, as the `liquify` action's single command — so the
// document's undo and redo are gated off while a session is live and
// Cmd+Z / Shift+Cmd+Z undo and redo strokes instead.

import { computed, ref, shallowRef, watch, type WatchHandle } from 'vue'
import { spriteWorldTransform } from '@/canvas/geometry'
import {
  applyStamp,
  createLiquifyGrid,
  isIdentity,
  replayStrokes,
  resetGrid,
  type LiquifyGrid,
} from '@/canvas/liquify-mesh'
import { LiquifyRenderer, type LiquifyViewRect } from '@/canvas/liquify-render'
import {
  buildLiquifiedRectSprite,
  flattenedFrameContent,
  frameStrokesToRect,
  rectStrokesToFrame,
} from '@/canvas/liquify-sprite'
import { commitPreparedCommand } from '@/application/commit'
import { actionApplied, actionRejected, type Action, type ActionResult } from '@/types/action'
import type { CanvasSprite, SpriteId, Vector2, WorldBounds } from '@/types/canvas'
import type { AnyCommand } from '@/types/command'
import {
  strokeModeFor,
  type LiquifyMode,
  type LiquifyStamp,
  type LiquifyStroke,
} from '@/types/liquify'
import { useDocumentStore } from './useDocumentStore'
import { isDragTooSmall } from './useViewport'
import { isEffectivelyVisible, isTextSprite } from '@/canvas/document'
import { createFrameSprite } from './useFrameSprite'
import { createLiquifyRectCommand, createLiquifySpriteCommand } from './useLiquifyCommand'
import { useSessionState } from './useSessionState'
import { useToastStore } from './useToastStore'
import { useUiPrefs } from './useUiPrefs'

type LiquifyState = 'idle' | 'framing' | 'editing' | 'applying'

/** What a session or a `liquify` action works on. */
type LiquifyScope =
  | { kind: 'sprite'; spriteId: SpriteId }
  | { kind: 'rect'; rect: WorldBounds; frameSpriteId: SpriteId }

/** The transient picture of the warped target, in its local raster space. */
interface LiquifyView {
  canvas: HTMLCanvasElement
  rect: LiquifyViewRect
  /** Bumped per render, so a consumer can redraw a canvas whose element did not change. */
  version: number
}

interface Prepared {
  target: CanvasSprite
  grid: LiquifyGrid
  renderer: LiquifyRenderer
}

interface ActiveStroke {
  stroke: LiquifyStroke
  last: Vector2
  /** Time of the last held-still stamp, for the timer's fixed rate. */
  lastTick: number
  timer: number | null
}

/** The brush size slider's range, as a share of the target's shorter side. */
export const LIQUIFY_SIZE_MIN = 0.02
export const LIQUIFY_SIZE_MAX = 1
/** Upper bound of the transient view's side, in pixels. */
const VIEW_MAX_SIDE = 4096
/** Stamps per second while the pointer is held still. */
const HOLD_STAMPS_PER_SECOND = 60
/** Stamp spacing along a drag, as a share of the radius. */
const STAMP_SPACING = 0.2

const state = ref<LiquifyState>('idle')
const active = computed(() => state.value !== 'idle')
const scope = shallowRef<LiquifyScope | null>(null)
/** The sprite whose node shows the view: the selected sprite or the rect's frame. */
const targetId = computed<SpriteId | null>(() => {
  const s = scope.value
  if (!s) return null
  return s.kind === 'sprite' ? s.spriteId : s.frameSpriteId
})
const view = shallowRef<LiquifyView | null>(null)
const frameDragRect = ref<{ start: Vector2; current: Vector2 } | null>(null)
/** Strokes up to the undo boundary (the ones that show). */
const cursor = ref(0)
/** Recorded strokes, including the redo tail past the cursor. */
const strokeTotal = ref(0)
const stroking = ref(false)

let prepared: Prepared | null = null
let strokes: LiquifyStroke[] = []
let current: ActiveStroke | null = null
let viewVersion = 0
let frame: number | null = null
let zoomWatch: WatchHandle | null = null
let selectionBefore: SpriteId[] = []
/** Sessionless `liquify` runs in flight. */
let detachedRuns = 0

const canUndoStroke = computed(
  () => state.value === 'editing' && !stroking.value && cursor.value > 0,
)
const canRedoStroke = computed(
  () => state.value === 'editing' && !stroking.value && strokeTotal.value > cursor.value,
)

/** Whether ending the session now would lose work: a stroke shows or is being painted. */
const hasStrokes = computed(() => active.value && (cursor.value > 0 || stroking.value))

export function useLiquify() {
  return {
    state,
    active,
    scope,
    targetId,
    view,
    frameDragRect,
    cursor,
    hasStrokes,
    canUndoStroke,
    canRedoStroke,
    stroking,
    onActivate,
    onDeactivate,
    cancel,
    startFrameDrag,
    updateFrameDrag,
    placeFrame,
    beginStroke,
    moveStroke,
    endStroke,
    undoStroke,
    redoStroke,
    reset,
    setMode,
    nudgeSize,
    brushRadiusLocal,
    currentAction,
    targetSprite,
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

/**
 * Reads the selection before clearing it: one visible, settled sprite
 * becomes the scope at once; a hidden, pending or multi selection toasts and
 * falls through to framing, as does an empty one (silently).
 */
function onActivate(): void {
  endSession(false)
  const session = useSessionState()
  const selected = [...session.selectedSpriteIds.value]
  selectionBefore = selected
  session.clearSelection()
  const toast = useToastStore()
  if (selected.length > 1) toast.push('Select a single sprite to liquify it directly', 'info')
  const sprite =
    selected.length === 1
      ? useDocumentStore().sprites.value.find((o) => o.id === selected[0])
      : undefined
  if (
    sprite &&
    (!isEffectivelyVisible(useDocumentStore().document.value, sprite) ||
      sprite.status.kind !== 'idle')
  ) {
    toast.push('The selected sprite must be visible and settled', 'info')
  } else if (sprite && isTextSprite(sprite)) {
    // A text box's content is rendered from its text (@doc docs/frontend/text-boxes.md#what-a-text-box-allows).
    toast.push('Rasterize the text first to liquify it, or drag a rect', 'info')
  } else if (sprite) {
    begin(sprite, { kind: 'sprite', spriteId: sprite.id })
    return
  }
  state.value = 'framing'
}

function onDeactivate(): void {
  endSession(true)
}

/** Esc: a rect session goes back to framing; a sprite session, or framing itself, ends at the select tool. */
function cancel(): void {
  const wasRect = scope.value?.kind === 'rect'
  endSession(true)
  if (wasRect) state.value = 'framing'
  else useSessionState().setActiveTool('select')
}

function begin(target: CanvasSprite, next: LiquifyScope): void {
  const grid = createLiquifyGrid(target.content.width, target.content.height)
  prepared = { target, grid, renderer: new LiquifyRenderer(grid, target.composite.canvas) }
  strokes = []
  cursor.value = 0
  strokeTotal.value = 0
  scope.value = next
  state.value = 'editing'
  zoomWatch = watch(() => useDocumentStore().canvasSettings.value.zoom, requestRender)
  renderNow()
}

/**
 * Tears the session down exactly once. `restoreSelection` puts a sprite
 * scope's source back in the selection; `removeFrame` drops a rect scope's
 * transient frame (an apply leaves it to the command that consumes it).
 */
function endSession(restoreSelection: boolean, removeFrame = true): void {
  const wasActive = state.value !== 'idle'
  stopTimer()
  current = null
  stroking.value = false
  zoomWatch?.stop()
  zoomWatch = null
  if (frame !== null) {
    cancelAnimationFrame(frame)
    frame = null
  }
  prepared?.renderer.dispose()
  prepared = null
  const ended = scope.value
  scope.value = null
  view.value = null
  frameDragRect.value = null
  strokes = []
  cursor.value = 0
  strokeTotal.value = 0
  state.value = 'idle'
  const store = useDocumentStore()
  if (ended?.kind === 'rect' && removeFrame) store.removeSprite(ended.frameSpriteId)
  if (wasActive && restoreSelection && ended?.kind === 'sprite') {
    const session = useSessionState()
    const stillThere = store.sprites.value.some((o) => o.id === ended.spriteId)
    if (stillThere && session.selectedSpriteIds.value.size === 0) {
      session.replaceSelection(selectionBefore.length > 0 ? selectionBefore : [ended.spriteId])
    }
  }
  if (restoreSelection) selectionBefore = []
}

// ---------------------------------------------------------------------------
// Framing (nothing selected)
// ---------------------------------------------------------------------------

function startFrameDrag(world: Vector2): void {
  if (state.value !== 'framing') return
  frameDragRect.value = { start: { ...world }, current: { ...world } }
}

function updateFrameDrag(world: Vector2): void {
  if (state.value !== 'framing' || !frameDragRect.value) return
  frameDragRect.value = { ...frameDragRect.value, current: { ...world } }
}

/** Drag end: a rect that is not tiny on screen becomes the scope. */
function placeFrame(): void {
  const drag = frameDragRect.value
  frameDragRect.value = null
  if (!drag || state.value !== 'framing') return
  const rect = {
    x: Math.min(drag.start.x, drag.current.x),
    y: Math.min(drag.start.y, drag.current.y),
    width: Math.abs(drag.current.x - drag.start.x),
    height: Math.abs(drag.current.y - drag.start.y),
  }
  if (isDragTooSmall(rect.width, rect.height)) return
  const frameSprite = placeRectFrame(rect)
  begin(frameSprite, { kind: 'rect', rect, frameSpriteId: frameSprite.id })
}

/** Adds the transient frame at the top of the stack, filled with the flattened picture inside the rect. */
function placeRectFrame(rect: WorldBounds): CanvasSprite {
  const store = useDocumentStore()
  const sprite = createFrameSprite(rect)
  store.addSprite(sprite)
  store.setSpriteContent(sprite.id, flattenedFrameContent(store.document.value, sprite.id))
  return store.sprites.value.find((o) => o.id === sprite.id) ?? sprite
}

// ---------------------------------------------------------------------------
// Rendering the view
// ---------------------------------------------------------------------------

/** Coalesces grid changes into one render per animation frame. */
function requestRender(): void {
  if (state.value !== 'editing' || frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    renderNow()
  })
}

function renderNow(): void {
  const live = prepared
  if (!live || state.value === 'idle') return
  const rect = { x: 0, y: 0, width: live.grid.width, height: live.grid.height }
  const m = spriteWorldTransform(live.target).getMatrix()
  const zoom = useDocumentStore().canvasSettings.value.zoom
  const dpr = window.devicePixelRatio || 1
  const scaleX = Math.hypot(m[0]!, m[1]!) * zoom * dpr
  const scaleY = Math.hypot(m[2]!, m[3]!) * zoom * dpr
  // Never above the raster's own detail, never past the GPU's limits.
  const sx = Math.min(1, scaleX)
  const sy = Math.min(1, scaleY)
  const side = Math.min(VIEW_MAX_SIDE, live.renderer.maxSide)
  const fit = Math.min(1, side / (rect.width * sx), side / (rect.height * sy))
  const canvas = live.renderer.render(
    rect,
    Math.max(1, Math.ceil(rect.width * sx * fit)),
    Math.max(1, Math.ceil(rect.height * sy * fit)),
  )
  view.value = { canvas, rect, version: ++viewVersion }
}

// ---------------------------------------------------------------------------
// Strokes
// ---------------------------------------------------------------------------

/** The live target sprite (the selected sprite, or the rect's frame). */
function targetSprite(): CanvasSprite | null {
  return prepared?.target ?? null
}

/** The brush radius in the target's local raster pixels. */
function brushRadiusLocal(): number {
  const live = prepared
  if (!live) return 0
  const ratio = useUiPrefs().liquifySizeRatio.value
  return (ratio * Math.min(live.grid.width, live.grid.height)) / 2
}

function toLocal(world: Vector2): Vector2 | null {
  const live = prepared
  if (!live) return null
  return spriteWorldTransform(live.target).invert().point(world)
}

function stamp(at: LiquifyStamp): void {
  const live = prepared
  const active = current
  if (!live || !active) return
  const { mode, radius, force } = active.stroke
  applyStamp(live.grid, mode, at, radius, force)
  active.stroke.stamps.push(at)
  requestRender()
}

function beginStroke(world: Vector2, reversed: boolean): void {
  if (state.value !== 'editing' || current) return
  const local = toLocal(world)
  if (!local) return
  const prefs = useUiPrefs()
  const stroke: LiquifyStroke = {
    mode: strokeModeFor(prefs.liquifyMode.value, reversed),
    radius: brushRadiusLocal(),
    force: Math.min(1, Math.max(0.01, prefs.liquifyForce.value)),
    stamps: [],
  }
  current = { stroke, last: local, lastTick: performance.now(), timer: null }
  stroking.value = true
  if (stroke.mode !== 'warp') {
    stamp({ x: local.x, y: local.y, dx: 0, dy: 0 })
    startTimer()
  }
}

/**
 * Warp stamps along the drag with the motion since the previous stamp; the
 * other modes stamp at even spacing along the path (and keep stamping while
 * the pointer is held still, from the timer).
 */
function moveStroke(world: Vector2): void {
  const active = current
  if (!active) return
  const local = toLocal(world)
  if (!local) return
  const from = active.last
  const dx = local.x - from.x
  const dy = local.y - from.y
  const distance = Math.hypot(dx, dy)
  const spacing = Math.max(1, active.stroke.radius * STAMP_SPACING)
  if (active.stroke.mode === 'warp') {
    if (distance === 0) return
    const steps = Math.max(1, Math.ceil(distance / spacing))
    for (let i = 0; i < steps; i++) {
      stamp({
        x: from.x + (dx * i) / steps,
        y: from.y + (dy * i) / steps,
        dx: dx / steps,
        dy: dy / steps,
      })
    }
    active.last = local
    return
  }
  if (distance < spacing) return
  const steps = Math.floor(distance / spacing)
  for (let i = 1; i <= steps; i++) {
    stamp({
      x: from.x + (dx * i * spacing) / distance,
      y: from.y + (dy * i * spacing) / distance,
      dx: 0,
      dy: 0,
    })
  }
  active.last = {
    x: from.x + (dx * steps * spacing) / distance,
    y: from.y + (dy * steps * spacing) / distance,
  }
}

function startTimer(): void {
  const tick = (now: number): void => {
    const active = current
    if (!active) return
    const interval = 1000 / HOLD_STAMPS_PER_SECOND
    // A fixed stamp rate, whatever the display's refresh rate; capped so a
    // stalled tab does not unload a burst of stamps on return.
    let due = Math.min(4, Math.floor((now - active.lastTick) / interval))
    if (due > 0) active.lastTick = now
    while (due-- > 0) stamp({ x: active.last.x, y: active.last.y, dx: 0, dy: 0 })
    active.timer = requestAnimationFrame(tick)
  }
  if (current) current.timer = requestAnimationFrame(tick)
}

function stopTimer(): void {
  if (current?.timer != null) cancelAnimationFrame(current.timer)
  if (current) current.timer = null
}

/** Pointer release: a stroke with stamps joins the history, dropping any redo tail. */
function endStroke(): void {
  const active = current
  if (!active) return
  stopTimer()
  current = null
  stroking.value = false
  if (active.stroke.stamps.length === 0) return
  strokes = strokes.slice(0, cursor.value)
  strokes.push(active.stroke)
  cursor.value = strokes.length
  strokeTotal.value = strokes.length
}

function replayToCursor(): void {
  const live = prepared
  if (!live) return
  replayStrokes(live.grid, strokes.slice(0, cursor.value))
  requestRender()
}

function undoStroke(): void {
  if (!canUndoStroke.value) return
  cursor.value--
  replayToCursor()
}

function redoStroke(): void {
  if (!canRedoStroke.value) return
  cursor.value++
  replayToCursor()
}

/** Backspace: back to the pristine picture. The strokes stay as the redo tail. */
function reset(): void {
  const live = prepared
  if (!live || state.value !== 'editing' || current) return
  cursor.value = 0
  resetGrid(live.grid)
  requestRender()
}

function setMode(mode: LiquifyMode): void {
  useUiPrefs().liquifyMode.value = mode
}

function nudgeSize(factor: number): void {
  const size = useUiPrefs().liquifySizeRatio
  size.value = Math.min(LIQUIFY_SIZE_MAX, Math.max(LIQUIFY_SIZE_MIN, size.value * factor))
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** The action that commits the session as it stands (the panel and Enter dispatch it). */
function currentAction(): Extract<Action, { type: 'liquify' }> | null {
  const live = prepared
  const s = scope.value
  if (!live || !s || state.value !== 'editing' || current) return null
  const shown = strokes.slice(0, cursor.value)
  if (s.kind === 'sprite') {
    return { type: 'liquify', scope: { kind: 'sprite', spriteId: s.spriteId }, strokes: shown }
  }
  return {
    type: 'liquify',
    scope: { kind: 'rect', rect: { ...s.rect } },
    strokes: frameStrokesToRect(shown, live.target, s.rect),
  }
}

function sameRect(a: WorldBounds, b: WorldBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** The live session's context when it holds the action's scope. */
function liveFor(action: Extract<Action, { type: 'liquify' }>): Prepared | null {
  const s = scope.value
  if (!prepared || !s || state.value !== 'editing') return null
  const target = action.scope
  if (s.kind === 'sprite' && target.kind === 'sprite' && s.spriteId === target.spriteId) {
    return prepared
  }
  if (s.kind === 'rect' && target.kind === 'rect' && sameRect(s.rect, target.rect)) return prepared
  return null
}

/** Whether a `liquify` action can run now: no session holds a different scope or is busy. */
export function liquifyActionIsAvailable(action: Extract<Action, { type: 'liquify' }>): boolean {
  if (detachedRuns > 0) return false
  if (state.value === 'idle' || state.value === 'framing') return true
  return liveFor(action) !== null && !current
}

/**
 * The `liquify` handler. A live session on the same scope supplies its grid
 * and target; otherwise both are built here (a rect gets its transient frame
 * first). The strokes are replayed from the pristine grid, the target's
 * rasters are warped, the session (if any) ends, and the result is
 * committed as one command.
 */
export function runLiquifyAction(action: Extract<Action, { type: 'liquify' }>): ActionResult {
  const store = useDocumentStore()
  const live = liveFor(action)
  let context: Prepared
  let frameId: SpriteId | null = null
  if (live) {
    context = live
    if (action.scope.kind === 'rect') frameId = live.target.id
  } else {
    let target: CanvasSprite
    if (action.scope.kind === 'sprite') {
      const { spriteId } = action.scope
      const sprite = store.sprites.value.find((o) => o.id === spriteId)
      if (!sprite) return actionRejected('the sprite no longer exists')
      target = sprite
    } else {
      target = placeRectFrame(action.scope.rect)
      frameId = target.id
    }
    const grid = createLiquifyGrid(target.content.width, target.content.height)
    context = { target, grid, renderer: new LiquifyRenderer(grid, target.composite.canvas) }
    detachedRuns++
  }

  let committed = false
  const cleanUp = (): void => {
    if (live) return
    context.renderer.dispose()
    detachedRuns--
    if (frameId !== null && !committed) store.removeSprite(frameId)
  }

  const local =
    action.scope.kind === 'rect'
      ? rectStrokesToFrame(action.strokes, context.target, action.scope.rect)
      : action.strokes
  replayStrokes(context.grid, local)
  if (isIdentity(context.grid)) {
    if (live) replayToCursor()
    cleanUp()
    return actionRejected('the strokes leave the picture unchanged')
  }

  if (live) state.value = 'applying'
  let command: AnyCommand | null
  try {
    if (action.scope.kind === 'sprite') {
      const content = context.renderer.warpRaster(context.target.content)
      const mask = context.renderer.warpRaster(context.target.mask)
      command = createLiquifySpriteCommand(context.target.id, content, mask)
    } else {
      const content = context.renderer.warpRaster(context.target.content)
      command = createLiquifyRectCommand(
        buildLiquifiedRectSprite(context.target, content),
        context.target.id,
      )
    }
  } catch (error) {
    if (live) {
      state.value = 'editing'
      replayToCursor()
    }
    cleanUp()
    return actionRejected(
      `Liquify failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!command) {
    cleanUp()
    return actionRejected('the sprite must be settled')
  }

  // The rect's frame is consumed by the command, never removed here.
  if (live) endSession(false, false)
  committed = true
  const result = commitPreparedCommand(command)
  cleanUp()
  if (live) {
    if (action.scope.kind === 'sprite') {
      useSessionState().replaceSelection([action.scope.spriteId])
    }
    selectionBefore = []
    useSessionState().setActiveTool('select')
  }
  return actionApplied({
    affectedSpriteIds: result ? [...result.createdSpriteIds, ...result.modifiedSpriteIds] : [],
  })
}
