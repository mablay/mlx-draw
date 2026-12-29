// composables/useMagicMask.ts
//
// Magic Mask session state machine.
// Module-singleton, same pattern as useSessionState: there
// is at most one session, and it spans the tool's pointer bindings, the
// overlay layer, and the hotkeys.
//
// States:
//  - 'idle'     — tool not active; no session.
//  - 'framing'  — tool active, waiting for the canvas drag that places the
//                 transient frame sprite. Activation adopts the frame from
//                 the selection instead when exactly one visible,
//                 non-pending sprite is selected: the transient frame is
//                 created at that sprite's world raster rect and the
//                 session enters 'aiming' directly, skipping the drag.
//  - 'aiming'   — frame placed, scope composite built, prompt set empty;
//                 pointer-rest hover aim assist is live.
//  - 'refining' — at least one committed point; the live mask reflects the
//                newest answered prediction. `c` applies Copy straight from
//                here; Enter and `r` open Remove's grow step, `i`
//                Isolate's. Each action works on at most the session's one
//                source, the adopted sprite: Copy makes one tightly masked
//                cut-out, Remove one patch sprite filled with the picture's
//                own continuation (@doc docs/backend/inpainting.md), and
//                Isolate both, the cut-out above the patch. New sprites land
//                above the source (on top for a dragged frame, which has no
//                source). The settled live mask is the review.
//  - 'removing' — the grow step of Remove or Isolate
//                (@doc docs/object-removal.md#the-grow-step): the stencil is fixed,
//                the panel shows Grow and Fade sliders (persisted) and the
//                overlay tints the change mask, re-rendered at reduced
//                resolution on the next animation frame after each change.
//                Enter or the action's own key applies: the fill is
//                requested from the backend (the buttons disable while it
//                runs) and the result committed; a failure toasts and keeps
//                the step. Esc returns to refining with the points kept.
//                Clicks do nothing here. Remove and Isolate need the LaMa
//                support asset; until it is ready they are unavailable.
//
// The frame sprite is a real, fully-transparent CanvasSprite at the top of
// the stack with status { kind: 'frame' } — never on the command stack,
// excluded from persistence and bounds passes. Ending the session removes it
// directly: cancel (Esc) restores 'framing' so the next drag starts a new
// session. An applied action hands the frame's removal to its command, ends
// the session, and switches to the select tool with the result selected
// (Copy's and Isolate's cut-out, Remove's patch).
//
// The bridge's `object-remove` and `object-isolate` actions run the same
// steps without a session (`runObjectRemovalAction`): frame placement,
// segmentation, the removal basis and the command come from
// composables/magicMaskSteps, which the pointer path uses too.
//
// A single point is ambiguous (part, sub-object, whole), so the backend
// answers every one-point set with all of SAM's candidate masks, small →
// large, and a default pick. All candidates are decoded together and held as
// the live candidate list; `liveMask` (what the overlay and the apply path
// read) is always the entry at `candidateIndex`. While exactly one point is
// committed and no request is in flight, cycling the index is purely local
// (no request). The choice is remembered for that first point and sent with
// every request, so it carries forward through later points (the backend
// refines that candidate's mask) and returning to a one-point set restores
// it from the server's answer; a multi-point answer carries a single
// candidate. Hover answers fill the list the same way, so promoting a hover
// answer on click keeps it.
//
// Soft matte: the live answers are binary masks with a short ramp, which keeps
// hover and clicks fast. Once the points have rested for a moment with no
// prediction running, the same prompt set is requested again with `matte`
// and the live mask settles to real alpha. The matte request has its own
// abort and generation tracking: any point change, cycle or session end
// cancels it, and an answer for a prompt set that has changed is dropped.
// Apply (Copy, or opening the grow step) fires a waiting matte at once and
// waits for it; a failed matte leaves the binary mask in place.
//
// There is no degeneracy gate: every prompt set answers a mask, and the user
// judges the selection from the live preview. Refinements reset and re-apply
// the FULL prompt set on every request — one request in flight at a time, a
// generation counter makes the newest response win, and a click during a
// hover request aborts the hover and issues the refine. A click landing on
// the exact position a hover answer was computed for promotes that answer
// with zero extra latency.

import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { spriteWorldRect } from '@/canvas/geometry'
import {
  REDRAW_BAND_MAX_PERCENT,
  type CanvasSprite,
  type SpriteId,
  type Vector2,
  type WorldBounds,
} from '@/types/canvas'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { isDragTooSmall } from '@/composables/useViewport'
import { isEffectivelyVisible } from '@/canvas/document'
import { useSessionState } from '@/composables/useSessionState'
import { useJobsStore } from '@/composables/useJobsStore'
import { useToastStore } from '@/composables/useToastStore'
import { segmentEntity } from '@/backend/segment'
import { buildFlattenedCutout } from '@/tools/cutout'
import {
  prepareRemoval,
  removalPreview as buildRemovalPreview,
  type RemovalBasis,
  type RemovalPreview,
  type RemovalSettings,
} from '@/tools/removal'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { createCopyWithinMaskCommand } from './useWithinMaskCommand'
import {
  buildRemovalCommand,
  decodeCandidates,
  encodeScope,
  formatRemovalFailure,
  formatSegmentFailure,
  paintedAlphaAt,
  PAINTED_ALPHA_MIN,
  placeScopeFrame,
  wirePoints,
  type MagicMaskLiveMask,
  type MagicMaskPoint,
  type MagicMaskRemovalAction,
  type MagicMaskScope,
} from './magicMaskSteps'
import { commitPreparedCommand } from '@/application/commit'
import { actionApplied, actionRejected, type Action, type ActionResult } from '@/types/action'
import type { AnyCommand } from '@/types/command'

/**
 * Screen-space radius around a committed point marker inside which a click
 * removes that point instead of adding one (compensated by stage zoom when
 * mapped to world distance).
 */
export const MAGIC_MASK_POINT_HIT_RADIUS_PX = 12

export type MagicMaskState = 'idle' | 'framing' | 'aiming' | 'refining' | 'removing'

/** The grow step's slider range, in % of the object's longer side (the redraw band's). */
export const MAGIC_MASK_REMOVAL_MAX_PERCENT = REDRAW_BAND_MAX_PERCENT

const state = ref<MagicMaskState>('idle')
/** True while a frame sprite exists (aiming / refining / removing) — the hotkey gate for a live session. */
const active = computed(
  () => state.value === 'aiming' || state.value === 'refining' || state.value === 'removing',
)
const frameSpriteId = ref<SpriteId | null>(null)
/** The sprite whose rect the session adopted as its frame (null for a dragged frame) — the session's source sprite. */
const adoptedSpriteId = ref<SpriteId | null>(null)
const frameDragRect = ref<{ start: Vector2; current: Vector2 } | null>(null)
const scope = ref<MagicMaskScope | null>(null)
const points = ref<readonly MagicMaskPoint[]>([])
/** Whether ending the session now would lose work: a point is placed. */
const hasPoints = computed(() => active.value && points.value.length > 0)
const liveMask = ref<MagicMaskLiveMask | null>(null)
const requestInFlight = ref(false)
/** Decoded candidates of the newest answer (small → large); `liveMask` is the one at `candidateIndex`. */
const liveCandidates = shallowRef<readonly MagicMaskLiveMask[]>([])
const candidateIndex = ref(0)
const candidateCount = computed(() => liveCandidates.value.length)
/** The action the grow step will apply; null outside 'removing'. */
const removalAction = ref<MagicMaskRemovalAction | null>(null)
/** The live change-mask preview while removing (the overlay tints it); null otherwise. */
const removalPreview = shallowRef<RemovalPreview | null>(null)
/** True while the fill is being requested and the result built. */
const removalBusy = ref(false)
/** The removal's stencil, picture and target, fixed when the grow step opens. */
let removalBasis: RemovalBasis | null = null
/** Pending animation frame of a slider-driven preview update (coalesces fast drags). */
let removalFrame: number | null = null
/** Aborts the fill request in flight (Back, cancel, session end). */
let removalController: AbortController | null = null

// Non-reactive request machinery: a version stamp bumped on every point-set
// change (hover answers are only promotable while the set is unchanged), a
// generation counter (only the newest request's response applies), the
// in-flight AbortController, the debounced hover timer and pointer, and the
// scope PNG encode (one per session, shared by every request).
let pointsVersion = 0
let generation = 0
let abortController: AbortController | null = null
let hoverTimer: ReturnType<typeof setTimeout> | null = null
let hoverPending: Vector2 | null = null
let encodePromise: Promise<Blob | null> | null = null
let matteTimer: ReturnType<typeof setTimeout> | null = null
let matteController: AbortController | null = null
let matteGeneration = 0
let mattePromise: Promise<void> | null = null

interface HoverCache {
  worldPoint: Vector2
  pointsVersion: number
}
let hoverCache: HoverCache | null = null

/** The candidate the user cycled to for the first point (re-applied for a one-point set at that point). */
let firstPointChoice: { point: Vector2; index: number } | null = null

const HOVER_DEBOUNCE_MS = 10
/** Rest time after the last answer before the soft matte is requested. */
const MATTE_IDLE_MS = 300

export function useMagicMask() {
  return {
    state,
    active,
    frameSpriteId,
    adoptedSpriteId,
    frameDragRect,
    scope,
    points,
    hasPoints,
    liveMask,
    requestInFlight,
    candidateIndex,
    candidateCount,
    cycleCandidate,
    canCycleCandidate,
    onActivate,
    onDeactivate,
    startFrameDrag,
    updateFrameDrag,
    placeFrame,
    adoptSprite,
    notePointer,
    commitPoint,
    removeLastPoint,
    removalAction,
    removalPreview,
    removalBusy,
    removalGrow: computed(() => removalPrefs().grow.value),
    removalFade: computed(() => removalPrefs().fade.value),
    setRemovalGrow,
    setRemovalFade,
    lamaStatus,
    canRemove,
    beginRemoval,
    removalKey,
    applyRemoval,
    backToRefining,
    applyCopy,
    applyDefault,
    cancel,
    consume,
  }
}

// ---------------------------------------------------------------------------
// Tool lifecycle
// ---------------------------------------------------------------------------

/**
 * Tool activation reads the selection BEFORE clearing it: exactly one
 * visible, non-pending sprite selected adopts that sprite's world raster
 * rect as the frame (the transient frame is created at the top of the
 * stack, the scope composite baked below it, and the session enters
 * 'aiming' directly — no drag needed). Any sprite (empty or not) can be
 * adopted; the adopted sprite is never touched by the session beyond
 * contributing to the scope. Hidden, pending, or multi selections refuse
 * with a toast and fall through to framing; nothing selected goes to
 * framing silently (drag framing). The adopted sprite is remembered as the
 * session's source sprite.
 */
function onActivate(): void {
  const session = useSessionState()
  const selected = [...session.selectedSpriteIds.value]
  session.clearSelection()

  const adopted = (() => {
    if (selected.length !== 1) return undefined
    const sprite = useDocumentStore().sprites.value.find((o) => o.id === selected[0])
    if (!sprite) return undefined
    if (
      !isEffectivelyVisible(useDocumentStore().document.value, sprite) ||
      sprite.status.kind === 'pending'
    ) {
      useToastStore().push('The selected sprite must be visible and settled', 'info')
      return undefined
    }
    return sprite
  })()
  if (selected.length > 1) {
    useToastStore().push('Select a single sprite to frame it directly', 'info')
  }

  // Clears any previous session (and its frame) before the new one starts.
  endSession('framing', true)
  if (adopted) {
    placeFrameAt(spriteWorldRect(adopted))
    adoptedSpriteId.value = adopted.id
  }
}

function onDeactivate(): void {
  endSession('idle', true)
}

/** Esc: the frame goes, the tool stays armed for the next drag. */
function cancel(): void {
  endSession('framing', true)
}

/**
 * An action consumed the session: everything clears, but the frame sprite's
 * removal belongs to the action's command (it is not undoable and must not
 * be resurrected by undo). The session ends ('idle'); see `finishApply`.
 */
function consume(): void {
  endSession('idle', false)
}

/**
 * After an applied action: end the session, commit its command (whose
 * declared selection policy selects the result — Copy's and Isolate's
 * cut-out, Remove's patch) and switch to the select tool, so the result is
 * ready to move or edit.
 */
function finishApply(command: AnyCommand): void {
  consume()
  commitPreparedCommand(command)
  useSessionState().setActiveTool('select')
}

function endSession(nextState: MagicMaskState, removeFrame: boolean): void {
  resetRequestState()
  clearRemoval()
  if (removeFrame) removeFrameSprite()
  frameSpriteId.value = null
  adoptedSpriteId.value = null
  frameDragRect.value = null
  scope.value = null
  encodePromise = null
  points.value = []
  pointsVersion++
  clearLive()
  hoverCache = null
  firstPointChoice = null
  state.value = nextState
}

/** Remove the frame sprite directly — not a command, not undoable. */
function removeFrameSprite(): void {
  const id = frameSpriteId.value
  frameSpriteId.value = null
  if (!id) return
  useDocumentStore().removeSprite(id)
}

function resetRequestState(): void {
  abortController?.abort()
  abortController = null
  generation++
  cancelMatte()
  if (hoverTimer !== null) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  hoverPending = null
  requestInFlight.value = false
}

// ---------------------------------------------------------------------------
// Frame placement (drag end, from the tool)
// ---------------------------------------------------------------------------

function startFrameDrag(worldPoint: Vector2): void {
  if (state.value !== 'framing') return
  frameDragRect.value = { start: { ...worldPoint }, current: { ...worldPoint } }
}

function updateFrameDrag(worldPoint: Vector2): void {
  if (state.value !== 'framing' || !frameDragRect.value) return
  frameDragRect.value.current = { ...worldPoint }
}

/**
 * Drag end: sizes the frame from the drag rect (refused when tiny on screen or
 * while a generation job runs) and hands off to `placeFrameAt`. A
 * too-small or refused drag just clears the rect — the tool stays in
 * 'framing'.
 */
function placeFrame(): void {
  const drag = frameDragRect.value
  frameDragRect.value = null
  if (!drag || state.value !== 'framing') return

  const width = Math.abs(drag.current.x - drag.start.x)
  const height = Math.abs(drag.current.y - drag.start.y)
  if (isDragTooSmall(width, height)) return
  if (useJobsStore().generationBusy.value) {
    useToastStore().push('Cancel the running generation first', 'error')
    return
  }

  placeFrameAt({
    x: Math.min(drag.start.x, drag.current.x),
    y: Math.min(drag.start.y, drag.current.y),
    width,
    height,
  })
}

/**
 * A click on a sprite while framing adopts it like an activation with that
 * sprite selected: the frame takes its world raster rect and the session
 * enters 'aiming'. Hidden, pending or frame sprites are refused silently.
 */
function adoptSprite(id: SpriteId): void {
  frameDragRect.value = null
  if (state.value !== 'framing') return
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === id)
  if (
    !sprite ||
    !isEffectivelyVisible(useDocumentStore().document.value, sprite) ||
    sprite.status.kind !== 'idle'
  ) {
    return
  }
  if (useJobsStore().generationBusy.value) {
    useToastStore().push('Cancel the running generation first', 'error')
    return
  }
  placeFrameAt(spriteWorldRect(sprite))
  adoptedSpriteId.value = sprite.id
}

/**
 * Frame placement shared by both entry paths — the drag end and the
 * activation-time adoption of a selected sprite's world rect: adds the
 * empty frame sprite directly at the top of the stack (no command), bakes
 * the scope composite below it, pre-warms the scope PNG encode (the
 * primer's encode-only pre-warm — every request awaits the same blob), and
 * enters 'aiming'.
 */
function placeFrameAt(rect: WorldBounds): void {
  const placed = placeScopeFrame(rect)
  frameSpriteId.value = placed.frameId
  scope.value = placed.scope
  points.value = []
  pointsVersion++
  clearLive()
  hoverCache = null
  resetRequestState()
  encodePromise = encodeScope(placed.scope.surface)
  state.value = 'aiming'
}

// ---------------------------------------------------------------------------
// Points + refinement loop
// ---------------------------------------------------------------------------

/**
 * Feed the pointer position while aiming: after the pointer rests for the
 * debounce, the aim assist predicts with the hovered point included so the
 * live preview already shows what a click there would select.
 */
function notePointer(worldPoint: Vector2): void {
  if (state.value !== 'aiming') return
  hoverPending = { x: worldPoint.x, y: worldPoint.y }
  armHover()
}

function armHover(): void {
  if (hoverTimer !== null) clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => {
    hoverTimer = null
    if (state.value !== 'aiming') {
      hoverPending = null
      return
    }
    if (requestInFlight.value) {
      armHover() // newest-pointer wins once the in-flight answer lands
      return
    }
    const pointer = hoverPending
    hoverPending = null
    if (!pointer) return
    fireHover(pointer)
  }, HOVER_DEBOUNCE_MS)
}

function fireHover(pointer: Vector2): void {
  const scopeValue = scope.value
  if (!scopeValue) return
  // Aim assist skips unpainted scope pixels — the same gate a click uses.
  if (paintedAlphaAt(scopeValue, pointer) < PAINTED_ALPHA_MIN) return
  void runRequest('hover', points.value, pointer)
}

/**
 * Click commit. Hit-test order: a click near a committed point's marker
 * (screen space, zoom-compensated) removes that point and re-refines — it
 * never adds. Otherwise the click must land on painted scope pixels
 * (alpha ≥ PAINTED_ALPHA_MIN at the mapped composite pixel) or it does
 * nothing. A commit appends the point in world space, enters 'refining',
 * promotes the hover answer when the click hits the exact hovered position,
 * and otherwise issues the refine request.
 */
function commitPoint(worldPoint: Vector2, label: 0 | 1): void {
  if (state.value !== 'aiming' && state.value !== 'refining') return
  const scopeValue = scope.value
  if (!scopeValue) return

  const zoom = useDocumentStore().canvasSettings.value.zoom
  const hitRadius = MAGIC_MASK_POINT_HIT_RADIUS_PX / Math.max(1e-6, zoom)
  const current = points.value
  for (let i = current.length - 1; i >= 0; i--) {
    const point = current[i]
    if (!point) continue
    const dx = point.x - worldPoint.x
    const dy = point.y - worldPoint.y
    if (dx * dx + dy * dy <= hitRadius * hitRadius) {
      removePointAt(i)
      return
    }
  }

  if (paintedAlphaAt(scopeValue, worldPoint) < PAINTED_ALPHA_MIN) return

  const next: MagicMaskPoint[] = [...current, { x: worldPoint.x, y: worldPoint.y, label }]
  points.value = next
  pointsVersion++
  state.value = 'refining'
  if (tryPromoteHover(worldPoint)) {
    scheduleMatte()
    return
  }
  void runRequest('refine', next)
}

/** Backspace: drop the newest point; an emptied set returns to 'aiming' with no live mask. */
function removeLastPoint(): void {
  if (state.value !== 'refining') return
  removePointAt(points.value.length - 1)
}

function removePointAt(index: number): void {
  const current = points.value
  if (index < 0 || index >= current.length) return
  const next = current.filter((_, i) => i !== index)
  if (index === 0) firstPointChoice = null
  points.value = next
  pointsVersion++
  hoverCache = null
  if (next.length === 0) {
    clearLive()
    state.value = 'aiming'
    return
  }
  void runRequest('refine', next)
}

/**
 * Tab: step to the next candidate size while exactly one point is committed
 * and the answer is settled. Local only — swaps `liveMask` and remembers the
 * choice for that point.
 */
function cycleCandidate(): void {
  if (!canCycleCandidate()) return
  const index = (candidateIndex.value + 1) % candidateCount.value
  const first = points.value[0]
  if (!first) return
  candidateIndex.value = index
  liveMask.value = liveCandidates.value[index] ?? null
  firstPointChoice = { point: { x: first.x, y: first.y }, index }
  scheduleMatte()
}

/** The gate shared by `cycleCandidate` and its hotkey. */
function canCycleCandidate(): boolean {
  return (
    state.value === 'refining' &&
    points.value.length === 1 &&
    candidateCount.value > 1 &&
    !requestInFlight.value
  )
}

function clearLive(): void {
  liveMask.value = null
  liveCandidates.value = []
  candidateIndex.value = 0
}

/**
 * Install a decoded answer in one step so the list, the index and
 * `liveMask` never disagree. The index is the backend's `chosen`, which
 * already honors the first-point choice the request carried.
 */
function applyAnswer(candidates: MagicMaskLiveMask[], chosen: number): void {
  const index = Math.min(Math.max(chosen, 0), candidates.length - 1)
  liveCandidates.value = candidates
  candidateIndex.value = index
  liveMask.value = candidates[index] ?? null
}

/** The remembered candidate index when it belongs to the set's first point. */
function firstCandidateFor(sessionPoints: readonly MagicMaskPoint[]): number | undefined {
  const first = sessionPoints[0]
  const remembered = firstPointChoice
  if (!first || !remembered) return undefined
  if (remembered.point.x !== first.x || remembered.point.y !== first.y) return undefined
  return remembered.index
}

/** The apply guard every action shares: refining, no prediction in flight, a live mask and frame. */
function settledAnswer(): {
  scopeValue: MagicMaskScope
  mask: MagicMaskLiveMask
  frameId: SpriteId
} | null {
  if (state.value !== 'refining') return null
  if (requestInFlight.value) return null
  if (points.value.length < 1) return null
  const scopeValue = scope.value
  const mask = liveMask.value
  const frameId = frameSpriteId.value
  if (!scopeValue || !mask || !frameId) return null
  return { scopeValue, mask, frameId }
}

/** The adopted sprite while it still exists — the session's one source sprite. */
function adoptedSprite(): CanvasSprite | null {
  const id = adoptedSpriteId.value
  if (!id) return null
  return useDocumentStore().sprites.value.find((o) => o.id === id) ?? null
}

/**
 * The session's target space for every action: the adopted sprite (native
 * resolution; the result lands directly above it in its group) or, for a
 * dragged frame or an adopted sprite that is gone meanwhile, the frame
 * sprite itself (~1 MP, landing on top of the stack).
 */
function applyTarget(frameId: SpriteId): CanvasSprite | null {
  return adoptedSprite() ?? useDocumentStore().sprites.value.find((o) => o.id === frameId) ?? null
}

let removalPrefsRefs: { grow: Ref<number>; fade: Ref<number> } | null = null

/** The persisted Grow and Fade (the sliders remember their last values), created once. */
function removalPrefs(): { grow: Ref<number>; fade: Ref<number> } {
  if (!removalPrefsRefs) {
    const prefs = useUiPrefs()
    removalPrefsRefs = { grow: prefs.magicMaskRemovalGrow, fade: prefs.magicMaskRemovalFade }
  }
  return removalPrefsRefs
}

function removalSettings(): RemovalSettings {
  const prefs = removalPrefs()
  return { grow: prefs.grow.value, fade: prefs.fade.value }
}

/** The LaMa support asset's status, as `GET /models` last reported it. */
const lamaStatus = computed(
  () => useCheckpoints().modelsInfo.value?.support_assets.lama?.status ?? 'unknown',
)

/** Remove and Isolate need the LaMa weights on disk; Copy does not. */
function canRemove(): boolean {
  return lamaStatus.value === 'ready'
}

/**
 * Remove or Isolate, step one — Enter, `r` or `i` from refining: the
 * stencil is computed once (`prepareRemoval`) and the session enters
 * 'removing', where the panel shows the Grow and Fade sliders and the
 * overlay tints the change mask live. When nothing painted lies inside the
 * mask, a toast explains and the session stays in refining.
 */
async function beginRemoval(action: MagicMaskRemovalAction): Promise<void> {
  if (!canRemove()) return
  if (matteIsPending()) await settleMatte()
  const settled = settledAnswer()
  if (!settled) return
  const { scopeValue, mask, frameId } = settled
  const target = applyTarget(frameId)
  if (!target) return
  const basis = prepareRemoval(useDocumentStore().document.value, scopeValue, mask, frameId, target)
  if (!basis) {
    useToastStore().push('Nothing to remove inside the frame', 'info')
    return
  }
  cancelMatte()
  removalBasis = basis
  removalAction.value = action
  state.value = 'removing'
  renderRemovalPreview()
}

/**
 * An action's own key (`r` Remove, `i` Isolate): from refining it opens the
 * grow step; while removing it applies when it names the pending action
 * and otherwise switches the pending action.
 */
async function removalKey(action: MagicMaskRemovalAction): Promise<void> {
  if (state.value !== 'removing') {
    await beginRemoval(action)
    return
  }
  if (removalBusy.value) return
  if (removalAction.value === action) await applyRemoval()
  else removalAction.value = action
}

function clampPercent(percent: number): number {
  return Math.min(MAGIC_MASK_REMOVAL_MAX_PERCENT, Math.max(0, Math.round(percent)))
}

/** Grow slider input: clamped, remembered; the preview follows on the next frame. */
function setRemovalGrow(percent: number): void {
  removalPrefs().grow.value = clampPercent(percent)
}

/** Fade slider input: clamped, remembered; the preview follows on the next frame. */
function setRemovalFade(percent: number): void {
  removalPrefs().fade.value = clampPercent(percent)
}

function scheduleRemovalPreview(): void {
  if (state.value !== 'removing' || removalFrame !== null) return
  removalFrame = requestAnimationFrame(() => {
    removalFrame = null
    renderRemovalPreview()
  })
}

function renderRemovalPreview(): void {
  if (state.value !== 'removing' || !removalBasis) return
  removalPreview.value = buildRemovalPreview(removalBasis, removalSettings())
}

function clearRemoval(): void {
  if (removalFrame !== null) cancelAnimationFrame(removalFrame)
  removalFrame = null
  removalController?.abort()
  removalController = null
  removalBasis = null
  removalAction.value = null
  removalPreview.value = null
  removalBusy.value = false
}

/** Esc while removing: drop the grow step (and any fill in flight) and return to refining with the points kept. */
function backToRefining(): void {
  if (state.value !== 'removing') return
  clearRemoval()
  state.value = 'refining'
}

/**
 * Remove or Isolate, step two — Enter, the action's key or Apply while
 * removing: the full-resolution plan at the sliders' values, the fill from
 * the backend, then the patch (and for Isolate, Copy's cut-out above it),
 * committed as one command; the session ends and the select tool takes
 * over with the result selected (the patch, or Isolate's cut-out). While
 * the fill runs the step is busy. A failure toasts and keeps the step; a
 * Back or cancel meanwhile drops the answer.
 */
async function applyRemoval(): Promise<void> {
  const basis = removalBasis
  const action = removalAction.value
  const frameId = frameSpriteId.value
  const scopeValue = scope.value
  const mask = liveMask.value
  if (state.value !== 'removing' || removalBusy.value) return
  if (!basis || !action || !frameId || !scopeValue || !mask) return
  const controller = new AbortController()
  removalController = controller
  removalBusy.value = true
  const current = (): boolean => removalController === controller && state.value === 'removing'
  try {
    const outcome = await buildRemovalCommand(
      {
        action,
        basis,
        settings: removalSettings(),
        scope: scopeValue,
        mask,
        frameId,
        sourceId: adoptedSprite()?.id ?? null,
        signal: controller.signal,
      },
      current,
    )
    if (!outcome) return
    if (!outcome.ok) {
      useToastStore().push(outcome.reason, 'info')
      return
    }
    finishApply(outcome.command)
  } catch (err) {
    if (!current()) return
    useToastStore().push(formatRemovalFailure(err), 'error')
  } finally {
    if (removalController === controller) {
      removalController = null
      removalBusy.value = false
    }
  }
}

/**
 * Copy: one cut-out of the flattened picture inside the mask
 * (`buildFlattenedCutout`), committed as one `copyWithinMask` command in the
 * session's target space (`applyTarget`). The cut-out is built
 * before the session is consumed: when nothing painted lies inside the mask,
 * a toast explains and the session stays live for further refinement.
 */
async function applyCopy(): Promise<void> {
  if (matteIsPending()) await settleMatte()
  const settled = settledAnswer()
  if (!settled) return
  const { scopeValue, mask, frameId } = settled
  const target = applyTarget(frameId)
  if (!target) return
  const doc = useDocumentStore()
  const source = adoptedSprite()
  const cutout = buildFlattenedCutout(doc.document.value, scopeValue, mask, frameId, target)
  if (!cutout) {
    useToastStore().push('Nothing to copy inside the frame', 'info')
    return
  }
  const command = createCopyWithinMaskCommand(cutout, frameId, source?.id ?? null)
  finishApply(command)
}

/** Enter: Remove — opens the grow step from refining, applies the pending action while removing. */
async function applyDefault(): Promise<void> {
  if (state.value === 'removing') {
    await applyRemoval()
    return
  }
  await beginRemoval('remove')
}

// ---------------------------------------------------------------------------
// Bridge actions: `object-remove` and `object-isolate`
// ---------------------------------------------------------------------------

type ObjectRemovalAction = Extract<Action, { type: 'object-remove' | 'object-isolate' }>

/** Sessionless `object-remove` / `object-isolate` runs in flight (segment, fill, commit). */
let detachedRuns = 0

/**
 * Whether a removal action can run now: no Magic Mask session is live, no
 * other run is in flight, and the LaMa weights are ready.
 */
export function objectRemovalActionIsAvailable(): boolean {
  return detachedRuns === 0 && !active.value && canRemove()
}

/**
 * The `object-remove` / `object-isolate` handler: the pointer session's
 * steps without the pointer. The frame is placed at the sprite's world rect
 * (the sprite is the source, as when adopted) or at the given rect, the
 * points are segmented once with the soft matte, and the basis, fill and
 * command are built exactly as the grow step's apply builds them. The
 * command consumes the frame; any failure removes it again.
 */
export async function runObjectRemovalAction(action: ObjectRemovalAction): Promise<ActionResult> {
  const store = useDocumentStore()
  const findSprite = (id: SpriteId): CanvasSprite | null =>
    store.sprites.value.find((o) => o.id === id) ?? null
  const source = action.spriteId === undefined ? null : findSprite(action.spriteId)
  if (action.spriteId !== undefined && !source) return actionRejected('the sprite no longer exists')
  const rect = source ? spriteWorldRect(source) : action.rect
  if (!rect) return actionRejected('give a spriteId or a rect')

  detachedRuns++
  const { frameId, scope: scopeValue } = placeScopeFrame(rect)
  let consumed = false
  try {
    const onPicture = action.points.some(
      (point) => point.label === 1 && paintedAlphaAt(scopeValue, point) >= PAINTED_ALPHA_MIN,
    )
    if (!onPicture) return actionRejected('no include point lies on painted pixels in the scope')
    const blob = await encodeScope(scopeValue.surface)
    if (!blob) return actionRejected('failed to encode the scope composite')
    let mask: MagicMaskLiveMask | undefined
    try {
      const result = await segmentEntity(blob, wirePoints(scopeValue, action.points), {
        matte: true,
      })
      const candidates = await decodeCandidates(result)
      mask = candidates[Math.min(Math.max(result.chosen, 0), candidates.length - 1)]
    } catch (err) {
      return actionRejected(formatSegmentFailure(err))
    }
    if (!mask) return actionRejected('the segmentation answered no mask')
    const target = (source && findSprite(source.id)) ?? findSprite(frameId)
    if (!target) return actionRejected('the frame is gone')
    const basis = prepareRemoval(store.document.value, scopeValue, mask, frameId, target)
    if (!basis) return actionRejected('nothing painted lies inside the mask')
    const prefs = removalSettings()
    let outcome
    try {
      outcome = await buildRemovalCommand({
        action: action.type === 'object-remove' ? 'remove' : 'isolate',
        basis,
        settings: { grow: action.grow ?? prefs.grow, fade: action.fade ?? prefs.fade },
        scope: scopeValue,
        mask,
        frameId,
        sourceId: source?.id ?? null,
      })
    } catch (err) {
      return actionRejected(formatRemovalFailure(err))
    }
    if (!outcome) return actionRejected('the removal was interrupted')
    if (!outcome.ok) return actionRejected(outcome.reason)
    consumed = true
    const committed = commitPreparedCommand(outcome.command)
    return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds ?? [] })
  } finally {
    detachedRuns--
    if (!consumed) store.removeSprite(frameId)
  }
}

// ---------------------------------------------------------------------------
// Request plumbing
// ---------------------------------------------------------------------------

/**
 * One request in flight; the generation counter makes the newest response
 * win. The full prompt set (plus the hovered point for aim assist) is mapped
 * to normalized scope coordinates — the wire API's convention — and posted
 * with the session's encoded scope blob. A superseded or aborted request
 * leaves the machinery to its successor; the caller owns failure toasts
 * (refines) or silence (aim assist).
 */
async function runRequest(
  kind: 'refine' | 'hover',
  sessionPoints: readonly MagicMaskPoint[],
  hoverPoint?: Vector2,
): Promise<void> {
  const scopeValue = scope.value
  if (!scopeValue || !encodePromise) return

  cancelMatte()
  abortController?.abort()
  const gen = ++generation
  const controller = new AbortController()
  abortController = controller
  requestInFlight.value = true
  const versionAtRequest = pointsVersion
  try {
    const blob = await encodePromise
    if (!blob) throw new Error('failed to encode the scope composite')
    if (gen !== generation) return
    const result = await segmentEntity(blob, wirePoints(scopeValue, sessionPoints, hoverPoint), {
      signal: controller.signal,
      firstCandidate: firstCandidateFor(sessionPoints),
    })
    if (gen !== generation) return
    const decoded = await decodeCandidates(result)
    if (gen !== generation) return

    applyAnswer(decoded, result.chosen)
    if (kind === 'hover' && hoverPoint) {
      hoverCache = { worldPoint: hoverPoint, pointsVersion: versionAtRequest }
    }
    if (kind === 'refine') scheduleMatte()
  } catch (err) {
    if (controller.signal.aborted) return
    if (kind === 'refine') useToastStore().push(formatSegmentFailure(err), 'error')
  } finally {
    if (abortController === controller) abortController = null
    if (gen === generation) requestInFlight.value = false
  }
}

// ---------------------------------------------------------------------------
// Soft matte
// ---------------------------------------------------------------------------

/** Arm the matte request: it fires after `MATTE_IDLE_MS` with no prediction running. */
function scheduleMatte(): void {
  cancelMatte()
  if (state.value !== 'refining' || points.value.length < 1 || !liveMask.value) return
  matteTimer = setTimeout(() => {
    matteTimer = null
    if (requestInFlight.value) {
      scheduleMatte()
      return
    }
    startMatte()
  }, MATTE_IDLE_MS)
}

/** Drop the armed timer and any matte request in flight; its answer will not apply. */
function cancelMatte(): void {
  if (matteTimer !== null) {
    clearTimeout(matteTimer)
    matteTimer = null
  }
  matteController?.abort()
  matteController = null
  matteGeneration++
  mattePromise = null
}

function matteIsPending(): boolean {
  return matteTimer !== null || mattePromise !== null
}

/** Fire a waiting matte now and resolve once the pending one has settled. */
async function settleMatte(): Promise<void> {
  if (matteTimer !== null) {
    clearTimeout(matteTimer)
    matteTimer = null
    startMatte()
  }
  if (mattePromise) await mattePromise
}

function startMatte(): void {
  const promise: Promise<void> = runMatte().finally(() => {
    if (mattePromise === promise) mattePromise = null
  })
  mattePromise = promise
}

/**
 * Request the current prompt set with `matte` and swap the live answer when
 * it lands. Silent on failure: the binary mask stays. The answer is dropped
 * when the points, a cycle or the session moved on meanwhile.
 */
async function runMatte(): Promise<void> {
  const scopeValue = scope.value
  const sessionPoints = points.value
  if (!scopeValue || !encodePromise || sessionPoints.length < 1) return
  const gen = ++matteGeneration
  const versionAtRequest = pointsVersion
  const controller = new AbortController()
  matteController = controller
  try {
    const blob = await encodePromise
    if (!blob || gen !== matteGeneration) return
    const result = await segmentEntity(blob, wirePoints(scopeValue, sessionPoints), {
      signal: controller.signal,
      firstCandidate: firstCandidateFor(sessionPoints),
      matte: true,
    })
    if (gen !== matteGeneration || versionAtRequest !== pointsVersion) return
    const decoded = await decodeCandidates(result)
    if (gen !== matteGeneration || versionAtRequest !== pointsVersion) return
    applyAnswer(decoded, result.chosen)
  } catch {
    // The binary mask stands; the user never sees a matte failure.
  } finally {
    if (matteController === controller) matteController = null
  }
}

/** A hover answer is promotable only while the prompt set is unchanged and the click hits its exact position. */
function tryPromoteHover(worldPoint: Vector2): boolean {
  const cache = hoverCache
  if (!cache) return false
  if (cache.pointsVersion !== pointsVersion) {
    hoverCache = null
    return false
  }
  if (cache.worldPoint.x !== worldPoint.x || cache.worldPoint.y !== worldPoint.y) return false
  hoverCache = null
  // The live mask already holds exactly this prediction — no extra request.
  return true
}

// The sliders drive the preview: every change re-renders it on the next
// animation frame while removing.
watch(
  () => [removalPrefs().grow.value, removalPrefs().fade.value],
  () => scheduleRemovalPreview(),
)
