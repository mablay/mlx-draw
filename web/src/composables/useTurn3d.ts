// composables/useTurn3d.ts
//
// 3D Turn session state machine (@doc docs/turn-3d.md). Module-singleton,
// same pattern as useMagicMask: at most one session, spanning the tool's
// pointer bindings, the transient sprite view, the panel and the hotkeys.
//
// States:
//  - 'idle'      — no session.
//  - 'awaiting'  — the tool was entered without a usable sprite selected; the
//                  panel asks for one and a click on a sprite starts the
//                  session on it. Esc leaves.
//  - 'inferring' — the tool was entered on one visible, settled sprite; its
//                  raster (or, for an empty sprite, the flattened canvas
//                  inside its rect) is posted for geometry. Esc cancels.
//  - 'turning'   — the mesh exists; gestures and sliders move the object
//                  relative to its own camera (MoGe's predicted intrinsics,
//                  identity pose), and the view re-renders in place.
//  - 'applying'  — the posed mesh is being rendered back to a new sprite.
//
// The session is never on the command stack: only the apply is, as the
// `turnSprite3d` command reached through the `turn-sprite-3d` action. While
// a session is live the source sprite is untouched in the document; the
// stage swaps its node's picture for the transient view (`view`), which
// fills the source's z-position, so sprites above it still cover it. Undo
// and redo are gated off while a session is live, as during Magic Mask.

import { computed, ref, shallowRef, watch, type WatchHandle } from 'vue'
import { Vector3 } from 'three'
import { BackendError } from '@/backend/base'
import { requestGeometry } from '@/backend/geometry'
import { spriteWorldTransform } from '@/canvas/geometry'
import {
  buildTurnMesh,
  clipPlanes,
  identityPose,
  pickSurface,
  poseMatrix,
  poseRotation,
  projectedFootprint,
  projectPoint,
  sourcePixelOf,
  surfacePointAt,
  indexFor,
  type LocalRect,
  type TurnCutMode,
  type TurnMesh,
  type TurnPose,
} from '@/canvas/turn-mesh'
import { TurnRenderer } from '@/canvas/turn-render'
import {
  buildTurnedSprite,
  canvasToPng,
  renderTurnedRaster,
  turnInputFor,
  type TurnInput,
} from '@/canvas/turn-sprite'
import type { CanvasSprite, SpriteId, Vector2 } from '@/types/canvas'
import { actionApplied, actionRejected, type ActionResult } from '@/types/action'
import type { Action, TurnPosePayload } from '@/types/action'
import { commitPreparedCommand } from '@/application/commit'
import { useDocumentStore } from './useDocumentStore'
import { isEffectivelyVisible } from '@/canvas/document'
import { useSessionState } from './useSessionState'
import { requireFeature } from './useFeatures'
import { useToastStore } from './useToastStore'
import { useUiPrefs } from './useUiPrefs'
import { createTurnSprite3dCommand } from './useTurnSprite3dCommand'

type Turn3dState = 'idle' | 'awaiting' | 'inferring' | 'turning' | 'applying'

/** The transient picture of the turned sprite, in the source sprite's local raster space. */
interface Turn3dView {
  canvas: HTMLCanvasElement
  rect: LocalRect
  /** Bumped per render, so a consumer can redraw a canvas whose element did not change. */
  version: number
}

/** Degrees of turn per screen pixel of pointer travel. */
const TURN_DEGREES_PER_PIXEL = 0.4
/** An orbit stops straight above and straight below, in degrees of pitch. */
const PITCH_LIMIT = 90
/** Upper bound of the transient view's side, in pixels. */
const VIEW_MAX_SIDE = 4096
/** The perspective slider's range (a focal-length multiplier). */
export const FOCAL_SCALE_MIN = 0.4
export const FOCAL_SCALE_MAX = 4
/** The depth slider keeps the pivot in front of the camera. */
export const DEPTH_OFFSET_MIN = -1
export const DEPTH_OFFSET_MAX = 0.8

interface Prepared {
  sprite: CanvasSprite
  mesh: TurnMesh
  renderer: TurnRenderer
  input: TurnInput
}

const state = ref<Turn3dState>('idle')
const active = computed(() => state.value !== 'idle')
const spriteId = ref<SpriteId | null>(null)
const pose = shallowRef<TurnPose | null>(null)
const view = shallowRef<Turn3dView | null>(null)
/** The pivot's position in world space, for the marker. */
const pivotMarker = ref<Vector2 | null>(null)
const highlight = ref(false)

let prepared: Prepared | null = null
let abortController: AbortController | null = null
let generation = 0
let viewVersion = 0
let frame: number | null = null
let zoomWatch: WatchHandle | null = null
let selectionBefore: SpriteId[] = []
/** Sessionless `turn-sprite-3d` runs in flight (inference, render, commit). */
let detachedRuns = 0

const angles = computed(() => {
  const { yaw, pitch, roll } = pose.value ?? { yaw: 0, pitch: 0, roll: 0 }
  return { yaw, pitch, roll }
})

export function useTurn3d() {
  return {
    state,
    active,
    spriteId,
    pose,
    view,
    pivotMarker,
    highlight,
    angles,
    onActivate,
    onDeactivate,
    adoptSprite,
    cancel,
    reset,
    currentAction,
    startOrbit,
    rollBy,
    moveBy,
    setPivotAtWorld,
    pivotWorld,
    setFocalScale,
    setDepthOffset,
    requestRender,
    mode: () => useUiPrefs().turnCutMode.value,
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

/**
 * The single sprite a session can start on, or null: exactly one visible,
 * settled sprite must be selected.
 */
function turnTarget(): CanvasSprite | null {
  const selected = [...useSessionState().selectedSpriteIds.value]
  if (selected.length !== 1) return null
  return usableSprite(selected[0]!)
}

function usableSprite(id: SpriteId): CanvasSprite | null {
  const store = useDocumentStore()
  const sprite = store.sprites.value.find((o) => o.id === id)
  return sprite &&
    isEffectivelyVisible(store.document.value, sprite) &&
    sprite.status.kind === 'idle'
    ? sprite
    : null
}

function onActivate(): void {
  endSession(false)
  if (!requireFeature('turn3d')) {
    // After the running tool switch, which this callback is part of.
    queueMicrotask(() => useSessionState().setActiveTool('select'))
    return
  }
  const sprite = turnTarget()
  if (!sprite) {
    state.value = 'awaiting'
    return
  }
  void begin(sprite)
}

/** A click on a sprite while awaiting one: selects it and starts the session. */
function adoptSprite(id: SpriteId): void {
  if (state.value !== 'awaiting') return
  const sprite = usableSprite(id)
  if (!sprite) return
  useSessionState().replaceSelection([id])
  void begin(sprite)
}

function onDeactivate(): void {
  endSession(true)
}

async function begin(sprite: CanvasSprite): Promise<void> {
  const session = useSessionState()
  selectionBefore = [...session.selectedSpriteIds.value]
  // The Transformer would frame the untouched source under the turned view.
  session.clearSelection()
  const mine = ++generation
  const controller = new AbortController()
  abortController = controller
  spriteId.value = sprite.id
  state.value = 'inferring'
  try {
    const next = await prepare(sprite, controller.signal)
    if (mine !== generation) {
      next.renderer.dispose()
      return
    }
    if (indexFor(next.mesh, 'stretch').length === 0) {
      next.renderer.dispose()
      useToastStore().push('Nothing visible to turn in this sprite', 'info')
      failSession()
      return
    }
    prepared = next
    pose.value = identityPose(next.mesh.pivot)
    state.value = 'turning'
    zoomWatch = watch(() => useDocumentStore().canvasSettings.value.zoom, requestRender)
    renderNow()
  } catch (error) {
    if (mine !== generation) return
    useToastStore().push(failureMessage(error), 'error')
    failSession()
  }
}

function failSession(): void {
  endSession(true)
  useSessionState().setActiveTool('select')
}

function failureMessage(error: unknown): string {
  if (error instanceof BackendError) {
    if (error.code === 'geometry_unavailable') return `3D Turn is unavailable: ${error.message}`
    if (error.code === 'network') return 'The backend is unreachable, so 3D Turn cannot run'
    return `3D Turn failed: ${error.message}`
  }
  return `3D Turn failed: ${error instanceof Error ? error.message : String(error)}`
}

/** Geometry for one sprite: its input, the answer, the mesh and a renderer textured with it. */
async function prepare(sprite: CanvasSprite, signal?: AbortSignal): Promise<Prepared> {
  const store = useDocumentStore()
  const input = turnInputFor(store.document.value, sprite)
  const png = await canvasToPng(input.rgba.canvas)
  const geometry = await requestGeometry(png, signal ? { signal } : {})
  const mesh = buildTurnMesh(geometry)
  return { sprite, mesh, renderer: new TurnRenderer(mesh, input.texture.canvas), input }
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

/** Esc: the session ends, nothing was touched. */
function cancel(): void {
  endSession(true)
  useSessionState().setActiveTool('select')
}

/** Tears the session down exactly once; `restoreSelection` puts the source back in the selection. */
function endSession(restoreSelection: boolean): void {
  const wasActive = state.value !== 'idle'
  generation++
  abortController?.abort()
  abortController = null
  zoomWatch?.stop()
  zoomWatch = null
  if (frame !== null) {
    cancelAnimationFrame(frame)
    frame = null
  }
  prepared?.renderer.dispose()
  prepared = null
  view.value = null
  pivotMarker.value = null
  pose.value = null
  highlight.value = false
  const id = spriteId.value
  spriteId.value = null
  state.value = 'idle'
  if (wasActive && restoreSelection) {
    const store = useDocumentStore()
    const session = useSessionState()
    const stillThere = id !== null && store.sprites.value.some((o) => o.id === id)
    if (stillThere && session.selectedSpriteIds.value.size === 0) {
      session.replaceSelection(selectionBefore.length > 0 ? selectionBefore : [id])
    }
  }
  selectionBefore = []
}

// ---------------------------------------------------------------------------
// Rendering the view
// ---------------------------------------------------------------------------

/** Coalesces pose changes into one render per animation frame. */
function requestRender(): void {
  if (state.value !== 'turning' || frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    renderNow()
  })
}

function renderNow(): void {
  const live = prepared
  const current = pose.value
  if (!live || !current || state.value === 'idle') return
  const mode = useUiPrefs().turnCutMode.value
  const rect = projectedFootprint(live.mesh, current, mode)
  if (!rect) {
    view.value = null
    return
  }
  const world = spriteWorldTransform(live.sprite)
  const m = world.getMatrix()
  const zoom = useDocumentStore().canvasSettings.value.zoom
  const dpr = window.devicePixelRatio || 1
  const scaleX = Math.hypot(m[0]!, m[1]!) * zoom * dpr
  const scaleY = Math.hypot(m[2]!, m[3]!) * zoom * dpr
  const side = Math.min(VIEW_MAX_SIDE, live.renderer.maxSide)
  const fit = Math.min(1, side / (rect.width * scaleX), side / (rect.height * scaleY))
  const canvas = live.renderer.render({
    pose: current,
    mode,
    highlight: highlight.value,
    view: rect,
    width: Math.max(1, Math.ceil(rect.width * scaleX * fit)),
    height: Math.max(1, Math.ceil(rect.height * scaleY * fit)),
  })
  view.value = { canvas, rect, version: ++viewVersion }
  pivotMarker.value = pivotWorld()
}

/** The pivot's current position in world space (where the marker sits). */
function pivotWorld(): Vector2 | null {
  const live = prepared
  const current = pose.value
  if (!live || !current) return null
  const moved = new Vector3(...current.pivot).applyMatrix4(poseMatrix(current))
  const projected = projectPoint(live.mesh, current, moved, clipPlanes(current).near)
  if (!projected) return null
  return spriteWorldTransform(live.sprite).point(projected)
}

// ---------------------------------------------------------------------------
// Gestures and controls
// ---------------------------------------------------------------------------

function setPose(next: TurnPose): void {
  pose.value = next
  requestRender()
}

/** An angle in degrees, wrapped into [-180, 180). */
function wrapDegrees(degrees: number): number {
  return ((((degrees + 180) % 360) + 360) % 360) - 180
}

/**
 * The directions of the sprite's own x and y axes on screen, unit length: the
 * sprite's rotation and flips on the canvas without its scale.
 */
function spriteAxesOnScreen(sprite: CanvasSprite): { x: Vector2; y: Vector2 } {
  const m = spriteWorldTransform(sprite).getMatrix()
  const unit = (x: number, y: number): Vector2 => {
    const length = Math.hypot(x, y) || 1
    return { x: x / length, y: y / length }
  }
  return { x: unit(m[0]!, m[1]!), y: unit(m[2]!, m[3]!) }
}

/**
 * Starts an orbit gesture. The returned function takes the pointer's total
 * travel since the press, in screen pixels, so the pose depends only on where
 * the pointer is: back at the press point, the pose is the one it started from,
 * even after the pitch ran into its limit. Right turns the front surface
 * right on screen, down tips it down, however the sprite is rotated or flipped
 * on the canvas. A pose set by something else during the gesture
 * (a reset) becomes the new starting point.
 */
function startOrbit(): (dxPixels: number, dyPixels: number) => void {
  let base = pose.value
  let expected = base
  let origin = { x: 0, y: 0 }
  let previous = origin
  return (dxPixels, dyPixels) => {
    const live = prepared
    const current = pose.value
    if (!live || !current || state.value !== 'turning') return
    if (!base || current !== expected) {
      base = current
      origin = previous
    }
    previous = { x: dxPixels, y: dyPixels }
    const screenX = (dxPixels - origin.x) * TURN_DEGREES_PER_PIXEL
    const screenY = (dyPixels - origin.y) * TURN_DEGREES_PER_PIXEL
    // The pose lives in the sprite's own raster space.
    const axes = spriteAxesOnScreen(live.sprite)
    const dx = screenX * axes.x.x + screenY * axes.x.y
    const dy = screenX * axes.y.x + screenY * axes.y.y
    // The orbit's axes are rolled with the view, so the travel is read in that
    // rolled frame and the surface still follows the pointer.
    const roll = (base.roll * Math.PI) / 180
    const yaw = base.yaw + dx * Math.cos(roll) - dy * Math.sin(roll)
    const pitch = base.pitch + dx * Math.sin(roll) + dy * Math.cos(roll)
    expected = {
      ...current,
      yaw: wrapDegrees(yaw),
      pitch: Math.min(PITCH_LIMIT, Math.max(-PITCH_LIMIT, pitch)),
    }
    setPose(expected)
  }
}

/** Roll within the screen plane, counter-clockwise on screen for a positive angle. */
function rollBy(radians: number): void {
  const live = prepared
  const current = pose.value
  if (!live || !current || state.value !== 'turning') return
  const { x, y } = spriteAxesOnScreen(live.sprite)
  // A flipped sprite shows its own rotation mirrored.
  const direction = x.x * y.y - x.y * y.x < 0 ? -1 : 1
  const degrees = (direction * radians * 180) / Math.PI
  setPose({ ...current, roll: wrapDegrees(current.roll + degrees) })
}

/** Moves the object in the screen plane by a world-space delta, at the pivot's depth. */
function moveBy(worldDx: number, worldDy: number): void {
  const live = prepared
  const current = pose.value
  if (!live || !current || state.value !== 'turning') return
  const inverse = spriteWorldTransform(live.sprite).invert()
  const origin = inverse.point({ x: 0, y: 0 })
  const local = inverse.point({ x: worldDx, y: worldDy })
  const du = local.x - origin.x
  const dv = local.y - origin.y
  const depth = 1 - current.dz
  setPose({
    ...current,
    dx: current.dx + (du * depth) / (live.mesh.fxPx * current.focalScale),
    dy: current.dy - (dv * depth) / (live.mesh.fyPx * current.focalScale),
  })
}

/**
 * Moves the pivot to the surface point under a world position. The object
 * keeps its place: the move absorbs the difference the new pivot makes to
 * the turn, so only later turns act about the new point.
 */
function setPivotAtWorld(world: Vector2): void {
  const live = prepared
  const current = pose.value
  if (!live || !current || state.value !== 'turning') return
  const local = spriteWorldTransform(live.sprite).invert().point(world)
  const hit = pickSurface(live.mesh, current, useUiPrefs().turnCutMode.value, local)
  if (!hit) return
  const oldDepth = Math.max(1e-6, -current.pivot[2])
  const newDepth = Math.max(1e-6, -hit[2])
  const rotation = poseRotation(current)
  const shift = new Vector3(...current.pivot).sub(new Vector3(...hit))
  const absorbed = shift.clone().sub(shift.clone().applyQuaternion(rotation))
  const move = new Vector3(current.dx, current.dy, current.dz)
    .multiplyScalar(oldDepth)
    .add(absorbed)
  setPose({
    ...current,
    pivot: hit,
    dx: move.x / newDepth,
    dy: move.y / newDepth,
    dz: Math.min(DEPTH_OFFSET_MAX, move.z / newDepth),
  })
}

function setFocalScale(value: number): void {
  const current = pose.value
  if (!current || state.value !== 'turning') return
  setPose({ ...current, focalScale: Math.min(FOCAL_SCALE_MAX, Math.max(FOCAL_SCALE_MIN, value)) })
}

function setDepthOffset(value: number): void {
  const current = pose.value
  if (!current || state.value !== 'turning') return
  setPose({ ...current, dz: Math.min(DEPTH_OFFSET_MAX, Math.max(DEPTH_OFFSET_MIN, value)) })
}

/** Back to the identity pose — the pixel-exact source. */
function reset(): void {
  const live = prepared
  if (!live || state.value !== 'turning') return
  setPose(identityPose(live.mesh.pivot))
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** The action that commits the session as it stands (the panel and Enter dispatch it). */
function currentAction(): Action | null {
  const live = prepared
  const current = pose.value
  const id = spriteId.value
  if (!live || !current || !id || state.value !== 'turning') return null
  return {
    type: 'turn-sprite-3d',
    spriteId: id,
    pose: payloadFromPose(live.mesh, current),
    mode: useUiPrefs().turnCutMode.value,
  }
}

function payloadFromPose(mesh: TurnMesh, current: TurnPose): TurnPosePayload {
  const isDefaultPivot = current.pivot.every((value, i) => value === mesh.pivot[i])
  return {
    yaw: current.yaw,
    pitch: current.pitch,
    roll: current.roll,
    dx: current.dx,
    dy: current.dy,
    dz: current.dz,
    focalScale: current.focalScale,
    pivot: isDefaultPivot ? null : sourcePixelOf(mesh, current.pivot),
  }
}

function poseFromPayload(mesh: TurnMesh, payload: TurnPosePayload): TurnPose {
  return {
    yaw: payload.yaw,
    pitch: payload.pitch,
    roll: payload.roll,
    dx: payload.dx,
    dy: payload.dy,
    dz: payload.dz,
    focalScale: payload.focalScale,
    pivot: payload.pivot ? surfacePointAt(mesh, payload.pivot) : mesh.pivot,
  }
}

/** Whether a `turn-sprite-3d` action can run now: no session holds a different sprite or is busy. */
export function turnActionIsAvailable(id: SpriteId): boolean {
  if (detachedRuns > 0) return false
  if (state.value === 'idle') return true
  return spriteId.value === id && state.value === 'turning'
}

/**
 * The `turn-sprite-3d` handler. A live session on the same sprite supplies
 * its geometry; otherwise the geometry is requested first. The posed mesh is
 * rendered, the session (if any) ends, and the replacement is committed as
 * one command.
 */
export async function runTurnAction(
  action: Extract<Action, { type: 'turn-sprite-3d' }>,
): Promise<ActionResult> {
  const store = useDocumentStore()
  const source = store.sprites.value.find((o) => o.id === action.spriteId)
  if (!source) return actionRejected('the sprite no longer exists')

  const live = state.value === 'turning' && spriteId.value === action.spriteId ? prepared : null
  let context: Prepared
  if (live) {
    context = live
    state.value = 'applying'
  } else {
    detachedRuns++
    try {
      context = await prepare(source)
    } catch (error) {
      detachedRuns--
      return actionRejected(failureMessage(error))
    }
  }
  let command
  try {
    const mode: TurnCutMode = action.mode ?? useUiPrefs().turnCutMode.value
    const turned = renderTurnedRaster(
      context.renderer,
      context.mesh,
      poseFromPayload(context.mesh, action.pose),
      mode,
    )
    if (!turned) {
      if (live) state.value = 'turning'
      return actionRejected('nothing of the sprite is in front of the camera')
    }
    command = createTurnSprite3dCommand(source.id, buildTurnedSprite(source, turned))
  } catch (error) {
    if (live) state.value = 'turning'
    return actionRejected(failureMessage(error))
  } finally {
    if (!live) {
      context.renderer.dispose()
      detachedRuns--
    }
  }
  if (live) endSession(false)
  const committed = commitPreparedCommand(command)
  if (live) useSessionState().setActiveTool('select')
  return actionApplied({
    affectedSpriteIds: committed
      ? [...committed.createdSpriteIds, ...committed.deletedSpriteIds]
      : [],
  })
}
