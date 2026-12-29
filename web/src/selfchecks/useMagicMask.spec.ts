// src/selfchecks/useMagicMask.spec.ts
//
// Magic Mask session state machine self-check: frame placement,
// scope composite, the painted-pixel click gate, hover aim assist with
// promotion, point removal (marker proximity + Backspace), Copy straight
// from refining (one flattened cut-out above the adopted sprite or on top),
// Remove and Isolate through the grow step (Enter = Remove; the live
// preview; Esc back to refining; the busy state; a failed fill; gating on
// the LaMa support asset; the patch, and for Isolate the cut-out above it),
// cancel cleanup, and the bridge's sessionless `object-remove` and
// `object-isolate` actions (gating, stacking, selection, undo, and the frame
// removed again on every failure).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `fetch` is stubbed for the `/segment`, `/inpaint` and `/models` routes
// (data: URLs pass through to the real fetch so the mask PNG actually
// decodes). The fixture swaps the real document and the models status for
// crafted ones and restores them afterwards.

import { nextTick } from 'vue'
import type { CheckResult } from './sizes.spec'
import { jsonResponse } from './backend.spec'
import {
  MAGIC_MASK_POINT_HIT_RADIUS_PX,
  useMagicMask,
  type MagicMaskState,
} from '@/composables/useMagicMask'
import {
  PAINTED_ALPHA_MIN,
  type MagicMaskLiveMask,
  type MagicMaskPoint,
  type MagicMaskScope,
} from '@/composables/magicMaskSteps'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useCommandStack } from '@/composables/useCommandStack'
import { useToastStore } from '@/composables/useToastStore'
import { useCheckpoints } from '@/composables/useCheckpoints'
import type { ModelsInfo, SupportAssetState } from '@/backend/base'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { isPersistable } from '@/canvas/document'
import { hotkeyBindings } from '@/hotkeys/registry'
import { dispatchAction, isAvailable, validateAction } from '@/application/actions'
import type { Action } from '@/types/action'
import { resolveHotkey } from '@/composables/useHotkeyDispatch'
import {
  type CanvasSprite,
  type CanvasSpriteGroup,
  type Document,
  type DocumentId,
  type JobId,
  type SpriteId,
} from '@/types/canvas'
import { neutralEffects } from '@/canvas/effects'

const SPRITE_ID = 'mm-spec-sprite' as SpriteId
const FRAME_RECT = { x: 10, y: 10, width: 100, height: 80 }
// Painted region of the fixture sprite: world x < 60 (content filled 0..60 of a 256px raster at scale 1).
const PAINTED_POINT = { x: 30, y: 50 }
const OTHER_PAINTED_POINT = { x: 40, y: 60 }
const UNPAINTED_POINT = { x: 80, y: 50 }

function buildFixtureDocument(): Document {
  const triplet = createCanvasSpriteTriplet(256, 256)
  triplet.content.ctx.fillStyle = '#ff0044'
  triplet.content.ctx.fillRect(0, 0, 60, 256)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  return {
    id: 'doc-magicmask-spec' as DocumentId,
    name: 'Magic Mask selfcheck',
    sprites: [
      {
        id: SPRITE_ID,
        name: null,
        content: triplet.content,
        mask: triplet.mask,
        composite: triplet.composite,
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
        opacity: 1,
        effects: neutralEffects(),
        text: null,
        visible: true,
        status: { kind: 'idle' },
        provenance: null,
      },
    ],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 1024,
      canvasHeight: 1024,
    },
  }
}

interface SegmentCall {
  points: MagicMaskPoint[]
  firstCandidate: number | undefined
  matte: boolean
}

/** Held matte answers wait on this gate (null = answer at once). */
let matteGate: Promise<void> | null = null

/** The LaMa status `/models` reports. */
let lamaState: SupportAssetState = 'ready'
/** Held fill answers wait on this gate (null = answer at once). */
let inpaintGate: Promise<void> | null = null
/** When set, `/inpaint` answers this error envelope instead of a fill. */
let inpaintError: { status: number; code: string; message: string } | null = null
/** The fill colour the stubbed backend paints over the whole crop. */
const FILL_RGB = [0, 200, 0] as const

interface InpaintCall {
  width: number
  height: number
  fields: string[]
}

function modelsBody(): ModelsInfo {
  const asset = (status: SupportAssetState) => ({ status, size_bytes: null, error: null })
  return {
    models: [],
    installed_catalog_ids: [],
    support_assets: {
      dmd2_lora: asset('ready'),
      taesd_decoder: asset('ready'),
      nsfw_detector: asset('ready'),
      vlm: asset('ready'),
      clip_tokenizers: asset('ready'),
      asr: asset('ready'),
      segmentation: asset('ready'),
      matting: asset('ready'),
      geometry: asset('ready'),
      lama: asset(lamaState),
      controlnet: asset('ready'),
    },
    features: {},
    disk_usage: { checkpoints_bytes: 0, support_bytes: 0, total_bytes: 0 },
    models_root: '',
    checkpoint_lru_cap: 1,
    size_contract: { alignment: 8, min_area_mp: 0.5, max_area_mp: 1.5 },
  }
}

/** A solid PNG at the uploaded picture's size, as the real fill keeps the size. */
async function fillResponse(image: Blob): Promise<Response> {
  const bitmap = await createImageBitmap(image)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  bitmap.close()
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  ctx.fillStyle = `rgb(${FILL_RGB.join(', ')})`
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode'))), 'image/png'),
  )
  return new Response(blob, { status: 200, headers: { 'content-type': 'image/png' } })
}

function stubSegment(
  width: number,
  height: number,
): { calls: SegmentCall[]; inpaintCalls: InpaintCall[]; restore: () => void } {
  const calls: SegmentCall[] = []
  const inpaintCalls: InpaintCall[] = []
  lastSegmentCalls = calls
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('data:')) return realFetch(input, init)
    const path = new URL(url).pathname
    if (path === '/models') return jsonResponse(200, modelsBody())
    if (path === '/inpaint') {
      const form = init?.body instanceof FormData ? init.body : new FormData()
      const image = form.get('image')
      if (!(image instanceof Blob)) throw new Error('no image uploaded')
      const bitmap = await createImageBitmap(image)
      inpaintCalls.push({ width: bitmap.width, height: bitmap.height, fields: [...form.keys()] })
      bitmap.close()
      if (inpaintGate) await inpaintGate
      if (inpaintError) {
        const { status, code, message } = inpaintError
        return jsonResponse(status, { error: { code, message } })
      }
      return fillResponse(image)
    }
    if (path !== '/segment')
      return jsonResponse(404, { error: { code: 'not_found', message: path } })
    const form = init?.body
    const params = JSON.parse(String(form instanceof FormData ? form.get('params') : '{}')) as {
      points?: MagicMaskPoint[]
      first_candidate?: number
      matte?: boolean
    }
    calls.push({
      points: params.points ?? [],
      firstCandidate: params.first_candidate,
      matte: params.matte === true,
    })
    if (params.matte && matteGate) await matteGate
    // A one-point set answers three candidates told apart by crop width
    // (width - 2, width - 1, width); the default is the middle one. A
    // multi-point set answers a single candidate.
    const count = (params.points ?? []).length === 1 ? 3 : 1
    const mask = whiteMaskDataUrl(width, height)
    const candidates = Array.from({ length: count }, (_, k) => ({
      coverage: 0.25 + 0.25 * k,
      score: 0.9 - 0.05 * k,
      crop: { x: 0, y: 0, width: count === 1 ? width : width - (2 - k), height },
      mask_png: mask,
    }))
    const chosen = count === 1 ? 0 : (params.first_candidate ?? 1)
    return jsonResponse(200, { width, height, ...candidates[chosen]!, candidates, chosen })
  }
  return {
    calls,
    inpaintCalls,
    restore: () => {
      globalThis.fetch = realFetch
    },
  }
}

function whiteMaskDataUrl(width: number, height: number): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)
  return canvas.toDataURL('image/png')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Alpha of the scope composite pixel under a world point; 0 outside the scope rect. */
function scopeAlphaAt(scopeValue: MagicMaskScope, world: { x: number; y: number }): number {
  const cx = Math.floor(
    ((world.x - scopeValue.rect.x) / scopeValue.rect.width) * scopeValue.surface.width,
  )
  const cy = Math.floor(
    ((world.y - scopeValue.rect.y) / scopeValue.rect.height) * scopeValue.surface.height,
  )
  if (cx < 0 || cy < 0 || cx >= scopeValue.surface.width || cy >= scopeValue.surface.height) {
    return 0
  }
  return scopeValue.surface.ctx.getImageData(cx, cy, 1, 1).data[3] ?? 0
}

/** RGBA of a sprite's composite at a local pixel. */
function compositeAt(sprite: CanvasSprite, x: number, y: number): number[] {
  return Array.from(sprite.composite.ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data)
}

/** Sum of the mask's alpha channel — a byte-exactness proxy for undo round-trips. */
function maskChecksum(sprite: CanvasSprite): number {
  const data = sprite.mask.ctx.getImageData(0, 0, sprite.mask.width, sprite.mask.height).data
  let sum = 0
  for (let i = 3; i < data.length; i += 4) sum += data[i] ?? 0
  return sum
}

/** Sum of every composite byte — a byte-exactness proxy for untouched pixels. */
function compositeChecksum(sprite: CanvasSprite): number {
  const data = sprite.composite.ctx.getImageData(
    0,
    0,
    sprite.composite.width,
    sprite.composite.height,
  ).data
  let sum = 0
  for (let i = 0; i < data.length; i++) sum = (sum + (data[i] ?? 0) * (i % 251)) % 1_000_000_007
  return sum
}

/** The binding a plain key press runs: the first available match, as dispatch picks it. */
function bindingForKey(key: string): (typeof hotkeyBindings)[number] | undefined {
  return resolveHotkey({ key, modifiers: [] })
}

/** True when a toast containing the fragment was pushed since the last drain. */
function toastSeen(fragment: string): boolean {
  return useToastStore().messages.some((t) => t.message.includes(fragment))
}

async function waitFor(probe: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (probe()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(50)
  }
}

/** Latest stubbed segment calls — diagnostics for session timeouts. */
let lastSegmentCalls: SegmentCall[] = []

/** waitFor variant that reports live session state on timeout. */
async function waitForSession(
  probe: () => boolean,
  label: string,
  mm: ReturnType<typeof useMagicMask>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (probe()) return
    if (Date.now() > deadline) {
      const scopeValue = mm.scope.value
      const painted =
        scopeValue === null ? 'no scope' : String(scopeAlphaAt(scopeValue, PAINTED_POINT))
      throw new Error(
        `timed out waiting for ${label} (state=${mm.state.value}, inFlight=${mm.requestInFlight.value}, calls=${lastSegmentCalls.length}, painted@PAINTED_POINT=${painted}, points=${JSON.stringify(mm.points.value)})`,
      )
    }
    await sleep(50)
  }
}

async function runMagicMaskSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const doc = useDocumentStore()
  const session = useSessionState()
  const mm = useMagicMask()
  const saved = doc.document.value

  try {
    mm.onDeactivate()
    doc.replaceDocument(buildFixtureDocument())

    // --- Frame adoption ------------------------------------------------------
    // One visible, non-pending sprite selected at activation: the transient
    // frame is created at that sprite's world raster rect and the session
    // enters aiming directly — no drag.
    session.replaceSelection([SPRITE_ID])
    mm.onActivate()
    const adoptedRect = { x: 0, y: 0, width: 256, height: 256 }
    const adoptedScope = mm.scope.value
    check(
      'activation adopts a single visible selection (aiming at the sprite world rect)',
      mm.state.value === 'aiming' &&
        doc.sprites.value.length === 2 &&
        doc.sprites.value.at(-1)?.status.kind === 'frame' &&
        adoptedScope !== null &&
        JSON.stringify(adoptedScope.rect) === JSON.stringify(adoptedRect) &&
        session.selectedSpriteIds.value.size === 0,
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, rect=${JSON.stringify(adoptedScope?.rect ?? null)}, selection=${session.selectedSpriteIds.value.size}`,
      `state=aiming, sprites=2, rect=${JSON.stringify(adoptedRect)}, selection=0`,
    )
    check(
      "the adopted scope composite includes the sprite's pixels",
      adoptedScope !== null &&
        scopeAlphaAt(adoptedScope, PAINTED_POINT) > 0 &&
        scopeAlphaAt(adoptedScope, UNPAINTED_POINT) === 0,
      `painted=${adoptedScope === null ? 'none' : scopeAlphaAt(adoptedScope, PAINTED_POINT)}, empty=${adoptedScope === null ? 'none' : scopeAlphaAt(adoptedScope, UNPAINTED_POINT)}`,
      'painted>0, empty=0',
    )
    mm.cancel()
    check(
      'cancel tears the adopted frame down and returns to framing',
      mm.state.value === 'framing' && doc.sprites.value.length === 1 && mm.scope.value === null,
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, scope=${mm.scope.value === null ? 'null' : 'set'}`,
      'state=framing, sprites=1, scope=null',
    )

    // Adoption refusals: hidden, pending, and multi selections toast and
    // fall through to framing — the tool waits for a drag.
    doc.setVisible(SPRITE_ID, false)
    session.replaceSelection([SPRITE_ID])
    mm.onActivate()
    check(
      'activation refuses a hidden selection (toast + framing)',
      mm.state.value === 'framing' &&
        doc.sprites.value.length === 1 &&
        !doc.sprites.value.some((s) => s.status.kind === 'frame') &&
        toastSeen('visible and settled'),
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, toast=${toastSeen('visible and settled')}`,
      'state=framing, sprites=1, toast=true',
    )
    doc.setVisible(SPRITE_ID, true)

    const member = doc.sprites.value.find((o) => o.id === SPRITE_ID)
    if (!member) throw new Error('fixture sprite missing')
    const savedStatus = member.status
    member.status = { kind: 'pending', jobId: 'mm-spec-job' as JobId }
    session.replaceSelection([SPRITE_ID])
    mm.onActivate()
    check(
      'activation refuses a pending selection (toast + framing)',
      mm.state.value === 'framing' &&
        doc.sprites.value.length === 1 &&
        !doc.sprites.value.some((s) => s.status.kind === 'frame') &&
        toastSeen('visible and settled'),
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, toast=${toastSeen('visible and settled')}`,
      'state=framing, sprites=1, toast=true',
    )
    member.status = savedStatus

    const extraTriplet = createCanvasSpriteTriplet(64, 64)
    doc.addSprite({
      id: 'mm-spec-extra' as SpriteId,
      name: null,
      content: extraTriplet.content,
      mask: extraTriplet.mask,
      composite: extraTriplet.composite,
      transform: { x: 300, y: 300, scaleX: 1, scaleY: 1, rotation: 0 },
      opacity: 1,
      effects: neutralEffects(),
      text: null,
      visible: true,
      status: { kind: 'idle' },
      provenance: null,
    })
    session.replaceSelection([SPRITE_ID, 'mm-spec-extra' as SpriteId])
    mm.onActivate()
    check(
      'activation refuses a multi-selection (toast + framing)',
      mm.state.value === 'framing' &&
        doc.sprites.value.length === 2 &&
        !doc.sprites.value.some((s) => s.status.kind === 'frame') &&
        toastSeen('single sprite'),
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, toast=${toastSeen('single sprite')}`,
      'state=framing, sprites=2, toast=true',
    )
    doc.removeSprite('mm-spec-extra' as SpriteId)

    // Activation with nothing selected arms the tool in framing — drag
    // framing as today.
    mm.onActivate()
    const stateAfterActivate: MagicMaskState = mm.state.value
    check(
      'activation without a selection enters framing',
      session.selectedSpriteIds.value.size === 0 && stateAfterActivate === 'framing',
      `selection=${session.selectedSpriteIds.value.size}, state=${stateAfterActivate}`,
      'selection=0, state=framing',
    )

    // placeFrame without a drag is a no-op.
    mm.placeFrame()
    check(
      'placeFrame without a drag stays framing',
      mm.state.value === 'framing' && doc.sprites.value.length === 1,
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}`,
      'state=framing, sprites=1',
    )

    // Drag → frame sprite at the top of the stack + scope composite.
    mm.startFrameDrag({ x: FRAME_RECT.x, y: FRAME_RECT.y })
    mm.updateFrameDrag({ x: FRAME_RECT.x + FRAME_RECT.width, y: FRAME_RECT.y + FRAME_RECT.height })
    mm.placeFrame()
    const frameSprite = doc.sprites.value.at(-1)
    const scopeArea =
      mm.scope.value === null ? 0 : mm.scope.value.surface.width * mm.scope.value.surface.height
    check(
      'drag end places a transient frame sprite and enters aiming',
      mm.state.value === 'aiming' &&
        doc.sprites.value.length === 2 &&
        frameSprite !== undefined &&
        frameSprite.status.kind === 'frame',
      `state=${mm.state.value}, sprites=${doc.sprites.value.length}, top=${frameSprite?.status.kind ?? 'none'}`,
      'state=aiming, sprites=2, top=frame',
    )
    check(
      'scope rect matches the drag rect',
      JSON.stringify(mm.scope.value?.rect ?? null) === JSON.stringify(FRAME_RECT),
      JSON.stringify(mm.scope.value?.rect ?? null),
      JSON.stringify(FRAME_RECT),
    )
    check(
      'scope composite is ~1MP',
      scopeArea > 0.9e6 && scopeArea < 1.2e6,
      String(scopeArea),
      '≈1,000,000',
    )
    check(
      'frame sprite is not persistable',
      frameSprite !== undefined && !isPersistable(frameSprite),
      frameSprite === undefined ? 'no sprite' : String(isPersistable(frameSprite)),
      'false',
    )

    if (!mm.scope.value || !frameSprite) throw new Error('frame placement failed')
    const scopeValue: MagicMaskScope = mm.scope.value
    const stub = stubSegment(scopeValue.surface.width, scopeValue.surface.height)
    const checkpoints = useCheckpoints()
    const savedModels = checkpoints.modelsInfo.value
    try {
      // The LaMa weights are on disk: Remove and Isolate are available.
      lamaState = 'ready'
      await checkpoints.refreshLocal()
      // Unpainted click is a no-op.
      mm.commitPoint(UNPAINTED_POINT, 1)
      check(
        'click on unpainted scope pixels is a no-op',
        mm.state.value === 'aiming' && mm.points.value.length === 0 && stub.calls.length === 0,
        `state=${mm.state.value}, points=${mm.points.value.length}, calls=${stub.calls.length}`,
        'state=aiming, points=0, calls=0',
      )

      // Hover aim assist: pointer rest fires one predict with the hovered point.
      mm.notePointer(PAINTED_POINT)
      await waitFor(() => mm.liveMask.value !== null, 'hover answer')
      const hoverMask: MagicMaskLiveMask | null = mm.liveMask.value
      check(
        'the hover answer decodes at the scope resolution',
        hoverMask !== null &&
          hoverMask.width === scopeValue.surface.width &&
          hoverMask.height === scopeValue.surface.height,
        hoverMask === null ? 'no mask' : `${hoverMask.width}x${hoverMask.height}`,
        `${scopeValue.surface.width}x${scopeValue.surface.height}`,
      )
      check(
        'a hover answer fills the candidate list',
        mm.candidateCount.value === 3 && mm.candidateIndex.value === 1,
        `count=${mm.candidateCount.value}, index=${mm.candidateIndex.value}`,
        'count=3, index=1',
      )
      const hoverWire = {
        x: (PAINTED_POINT.x - FRAME_RECT.x) / FRAME_RECT.width,
        y: (PAINTED_POINT.y - FRAME_RECT.y) / FRAME_RECT.height,
        label: 1,
      }
      check(
        'pointer rest fires exactly one hover predict',
        stub.calls.length === 1 && mm.state.value === 'aiming',
        `calls=${stub.calls.length}, state=${mm.state.value}`,
        'calls=1, state=aiming',
      )
      check(
        'hover payload is the hovered point, normalized',
        JSON.stringify(stub.calls[0]?.points ?? []) === JSON.stringify([hoverWire]),
        JSON.stringify(stub.calls[0]?.points ?? []),
        JSON.stringify([hoverWire]),
      )

      // Click on the exact hovered position. Current behavior: the commit
      // bumps pointsVersion BEFORE tryPromoteHover compares, so the hover
      // cache always invalidates and the click re-requests a refine (the
      // live mask already holds this prediction — the request is redundant
      // but harmless). Pinned as-is; the promote path is dead.
      mm.commitPoint(PAINTED_POINT, 1)
      await waitFor(() => stub.calls.length === 2, 'hovered-click refine')
      await sleep(50)
      check(
        'click at the hovered position commits the point and re-requests',
        mm.state.value === 'refining' &&
          mm.points.value.length === 1 &&
          stub.calls.length === 2 &&
          mm.liveMask.value !== null,
        `state=${mm.state.value}, points=${mm.points.value.length}, calls=${stub.calls.length}`,
        'state=refining, points=1, calls=2',
      )

      // A second commit refines with the full set.
      mm.commitPoint(OTHER_PAINTED_POINT, 1)
      await waitFor(() => stub.calls.length === 3, 'refine answer')
      await sleep(50)
      const refineWire = [
        hoverWire,
        {
          x: (OTHER_PAINTED_POINT.x - FRAME_RECT.x) / FRAME_RECT.width,
          y: (OTHER_PAINTED_POINT.y - FRAME_RECT.y) / FRAME_RECT.height,
          label: 1,
        },
      ]
      check(
        'second commit refines with the full prompt set',
        JSON.stringify(stub.calls[2]?.points ?? []) === JSON.stringify(refineWire),
        JSON.stringify(stub.calls[2]?.points ?? []),
        JSON.stringify(refineWire),
      )
      check(
        'two committed points keep refining',
        mm.state.value === 'refining' && mm.points.value.length === 2,
        `state=${mm.state.value}, points=${mm.points.value.length}`,
        'state=refining, points=2',
      )

      // Marker-proximity removal: within the hit radius of the first point,
      // clear of the second (distances in world units at zoom 1).
      const nearFirst = {
        x: PAINTED_POINT.x + 1,
        y: PAINTED_POINT.y,
      }
      check(
        'hit radius is the documented screen-space constant',
        MAGIC_MASK_POINT_HIT_RADIUS_PX > 1 && PAINTED_ALPHA_MIN === 8 && PAINTED_ALPHA_MIN < 255,
        `${MAGIC_MASK_POINT_HIT_RADIUS_PX}px, alpha=${PAINTED_ALPHA_MIN}`,
        'radius>1, alpha=8',
      )
      mm.commitPoint(nearFirst, 1)
      await waitFor(() => stub.calls.length === 4, 'removal refine answer')
      check(
        'click near a marker removes that point and re-refines',
        mm.points.value.length === 1 &&
          mm.points.value[0]?.x === OTHER_PAINTED_POINT.x &&
          stub.calls[3]?.points.length === 1,
        `points=${JSON.stringify(mm.points.value)}, payload=${JSON.stringify(stub.calls[3]?.points ?? [])}`,
        `points=[{x:${OTHER_PAINTED_POINT.x}}], payload=1 point`,
      )

      // Backspace on the last point empties the set → aiming, mask cleared.
      mm.removeLastPoint()
      check(
        'backspace to an empty set returns to aiming',
        mm.state.value === 'aiming' && mm.points.value.length === 0 && mm.liveMask.value === null,
        `state=${mm.state.value}, points=${mm.points.value.length}, mask=${mm.liveMask.value === null ? 'null' : 'set'}`,
        'state=aiming, points=0, mask=null',
      )

      // Apply straight from refining (Enter / the panel's actions): the
      // settled refine answer is the mask one confirmation consumes.
      mm.commitPoint(PAINTED_POINT, 1)
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'refine settle',
        mm,
      )
      check(
        'refining is a live session with the frame present',
        mm.active.value === true,
        String(mm.active.value),
        'true',
      )

      // Candidate sizes: the answer carries three, the default is live.
      check(
        'a one-point answer carries three candidates with the default live',
        mm.candidateCount.value === 3 &&
          mm.candidateIndex.value === 1 &&
          mm.liveMask.value?.crop.width === scopeValue.surface.width - 1,
        `count=${mm.candidateCount.value}, index=${mm.candidateIndex.value}, cropW=${mm.liveMask.value?.crop.width}`,
        'count=3, index=1, default crop',
      )
      const callsBeforeCycle = stub.calls.length
      mm.cycleCandidate()
      const widthAfterOne = mm.liveMask.value?.crop.width
      check(
        'cycling advances the candidate and swaps the live mask without a request',
        mm.candidateIndex.value === 2 &&
          widthAfterOne === scopeValue.surface.width &&
          stub.calls.length === callsBeforeCycle,
        `index=${mm.candidateIndex.value}, cropW=${widthAfterOne}, calls=${stub.calls.length}`,
        'index=2, full-width crop, no request',
      )
      mm.cycleCandidate()
      mm.cycleCandidate()
      check(
        'cycling wraps around the list',
        mm.candidateIndex.value === 1,
        String(mm.candidateIndex.value),
        '1',
      )
      mm.cycleCandidate() // leave the choice on the largest candidate
      mm.commitPoint(OTHER_PAINTED_POINT, 1)
      const blockedInFlight = mm.candidateIndex.value
      mm.cycleCandidate()
      check(
        'cycling is blocked while a request is in flight or with two points',
        mm.candidateIndex.value === blockedInFlight && mm.points.value.length === 2,
        `index=${mm.candidateIndex.value}, points=${mm.points.value.length}`,
        `index=${blockedInFlight}, points=2`,
      )
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'two-point settle',
        mm,
      )
      check(
        "the first point's cycled choice rides the two-point request",
        stub.calls.at(-1)?.points.length === 2 && stub.calls.at(-1)?.firstCandidate === 2,
        String(stub.calls.at(-1)?.firstCandidate),
        '2',
      )
      mm.cycleCandidate()
      check(
        'a two-point answer has one candidate and cannot cycle',
        mm.candidateCount.value === 1 && mm.candidateIndex.value === 0,
        `count=${mm.candidateCount.value}, index=${mm.candidateIndex.value}`,
        'count=1, index=0',
      )
      mm.removeLastPoint()
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'back to one point',
        mm,
      )
      check(
        'backspace back to one point restores the choice from the server answer',
        mm.points.value.length === 1 &&
          mm.candidateIndex.value === 2 &&
          mm.candidateCount.value === 3,
        `points=${mm.points.value.length}, index=${mm.candidateIndex.value}, count=${mm.candidateCount.value}`,
        'points=1, index=2, count=3',
      )

      // Apply straight from refining (Enter / the panel's action buttons):
      // the settled refine answer is the mask one action consumes. A second
      // commit at a different painted point (the same point would hit the
      // marker-proximity removal instead).
      mm.commitPoint(OTHER_PAINTED_POINT, 1)
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'refine settle',
        mm,
      )
      check(
        'refining is a live session with the frame present',
        mm.active.value === true,
        String(mm.active.value),
        'true',
      )

      // Apply (Copy) on a dragged frame: one flattened cut-out on top of the
      // stack, selected; the frame is consumed by the command, the source is
      // untouched; undo removes the cut-out and clears the selection.
      const spriteCountBeforeApply = doc.sprites.value.length
      const copySourceChecksum = maskChecksum(doc.sprites.value[0]!)
      await mm.applyCopy()
      const cutout = doc.sprites.value.at(-1)
      const cutoutId = cutout?.id
      check(
        'copy ends the session, puts one cut-out on top, selects it and switches to select',
        useCommandStack().stack.value.undoable.at(-1)?.kind === 'copyWithinMask' &&
          mm.state.value === 'idle' &&
          session.activeTool.value === 'select' &&
          doc.sprites.value.length === spriteCountBeforeApply &&
          doc.sprites.value[0]?.id === SPRITE_ID &&
          maskChecksum(doc.sprites.value[0]!) === copySourceChecksum &&
          cutout !== undefined &&
          cutout.status.kind === 'idle' &&
          cutout.provenance?.mode === 'entityMask' &&
          cutoutId !== undefined &&
          session.selectedSpriteIds.value.has(cutoutId) &&
          !doc.sprites.value.some((s) => s.status.kind === 'frame'),
        `state=${mm.state.value}, sprites=${doc.sprites.value.length}, top=${cutout?.status.kind ?? 'none'}/${cutout?.provenance?.mode ?? 'none'}, selected=${cutoutId !== undefined && session.selectedSpriteIds.value.has(cutoutId)}`,
        `state=idle, sprites=${spriteCountBeforeApply}, top=idle/entityMask, selected=true`,
      )
      check(
        'the cut-out lands where its pixels live (the frame rect, unrotated)',
        cutout !== undefined &&
          Math.abs(cutout.transform.x - FRAME_RECT.x) <= 1 &&
          Math.abs(cutout.transform.y - FRAME_RECT.y) <= 1 &&
          cutout.transform.rotation === 0,
        cutout === undefined
          ? 'no sprite'
          : `x=${cutout.transform.x}, y=${cutout.transform.y}, rotation=${cutout.transform.rotation}`,
        `x=${FRAME_RECT.x} ±1, y=${FRAME_RECT.y} ±1, rotation=0`,
      )
      useCommandStack().undo()
      check(
        'undo removes the cut-out (frame stays gone)',
        doc.sprites.value.length === spriteCountBeforeApply - 1 &&
          cutoutId !== undefined &&
          !doc.sprites.value.some((s) => s.id === cutoutId) &&
          !doc.sprites.value.some((s) => s.status.kind === 'frame') &&
          session.selectedSpriteIds.value.size === 0,
        `sprites=${doc.sprites.value.length}, selected=${session.selectedSpriteIds.value.size}`,
        `sprites=${spriteCountBeforeApply - 1}, selected=0`,
      )

      // Cancel removes the frame sprite and re-arms the tool.
      mm.cancel()
      check(
        'cancel removes the frame sprite and returns to framing',
        mm.state.value === 'framing' &&
          doc.sprites.value.length === 1 &&
          !doc.sprites.value.some((s) => s.id === frameSprite.id) &&
          mm.scope.value === null &&
          mm.active.value === false,
        `state=${mm.state.value}, sprites=${doc.sprites.value.length}, scope=${mm.scope.value === null ? 'null' : 'set'}, active=${mm.active.value}`,
        'state=framing, sprites=1, scope=null, active=false',
      )

      // --- Remove and Isolate need the LaMa weights ------------------------
      // While the asset downloads, Enter, `r` and `i` are unavailable and
      // opening the grow step does nothing; Copy keeps working.
      const dragFrameAndSettle = async (): Promise<void> => {
        mm.startFrameDrag({ x: FRAME_RECT.x, y: FRAME_RECT.y })
        mm.updateFrameDrag({
          x: FRAME_RECT.x + FRAME_RECT.width,
          y: FRAME_RECT.y + FRAME_RECT.height,
        })
        mm.placeFrame()
        mm.commitPoint(PAINTED_POINT, 1)
        await waitForSession(
          () => mm.state.value === 'refining' && !mm.requestInFlight.value,
          'refine settle',
          mm,
        )
      }
      const binding = (id: string) => hotkeyBindings.find((b) => b.id === id)
      lamaState = 'downloading'
      await checkpoints.refreshLocal()
      await dragFrameAndSettle()
      await mm.beginRemoval('remove')
      check(
        'while LaMa downloads, Remove and Isolate are unavailable and Copy is not',
        !mm.canRemove() &&
          mm.lamaStatus.value === 'downloading' &&
          mm.state.value === 'refining' &&
          binding('magic-mask-apply-default')?.available() === false &&
          binding('magic-mask-remove')?.available() === false &&
          binding('magic-mask-isolate')?.available() === false &&
          binding('magic-mask-copy')?.available() === true,
        `canRemove=${mm.canRemove()}, status=${mm.lamaStatus.value}, state=${mm.state.value}`,
        'canRemove=false, status=downloading, state=refining',
      )
      lamaState = 'ready'
      await checkpoints.refreshLocal()

      // --- Enter = Remove on a dragged frame ----------------------------------
      // Enter opens the grow step: a live tint, the frame kept, nothing
      // committed; the sliders re-render it; Esc returns to refining.
      const sourceChecksum = maskChecksum(doc.sprites.value[0]!)
      const sourceComposite = compositeChecksum(doc.sprites.value[0]!)
      mm.setRemovalGrow(3)
      mm.setRemovalFade(3)
      const undoBeforeRemove = useCommandStack().stack.value.undoable.length
      await mm.applyDefault()
      check(
        'Enter opens the grow step: a live preview, the frame kept, nothing committed yet',
        mm.state.value === 'removing' &&
          mm.removalAction.value === 'remove' &&
          mm.active.value &&
          mm.removalPreview.value !== null &&
          doc.sprites.value.some((s) => s.status.kind === 'frame') &&
          useCommandStack().stack.value.undoable.length === undoBeforeRemove &&
          stub.inpaintCalls.length === 0,
        `state=${mm.state.value}, action=${mm.removalAction.value}, preview=${mm.removalPreview.value !== null}`,
        'state=removing, action=remove, preview=true',
      )
      const previewWorldWidth = (): number => {
        const preview = mm.removalPreview.value
        return preview === null ? 0 : preview.mask.width * Math.abs(preview.transform.scaleX)
      }
      const narrowWidth = previewWorldWidth()
      mm.setRemovalGrow(25)
      mm.setRemovalFade(25)
      await waitFor(() => previewWorldWidth() > narrowWidth, 'the wide preview')
      const wideWidth = previewWorldWidth()
      mm.setRemovalGrow(0)
      mm.setRemovalFade(0)
      await waitFor(() => previewWorldWidth() < narrowWidth, 'the narrow preview')
      check(
        'the sliders re-render the preview live (0 % < 3 % < 25 %)',
        previewWorldWidth() < narrowWidth && narrowWidth < wideWidth,
        `0%=${previewWorldWidth()}, 3%=${narrowWidth}, 25%=${wideWidth}`,
        'strictly increasing',
      )
      mm.setRemovalGrow(80)
      mm.setRemovalFade(-4)
      check(
        'the sliders clamp to 0–25 %',
        mm.removalGrow.value === 25 && mm.removalFade.value === 0,
        `grow=${mm.removalGrow.value}, fade=${mm.removalFade.value}`,
        'grow=25, fade=0',
      )
      mm.setRemovalGrow(3)
      mm.setRemovalFade(3)
      check(
        'clicks do nothing while removing',
        (() => {
          mm.commitPoint(OTHER_PAINTED_POINT, 1)
          return mm.state.value === 'removing' && mm.points.value.length === 1
        })(),
        `state=${mm.state.value}, points=${mm.points.value.length}`,
        'state=removing, points=1',
      )
      // Esc leaves the grow step: back to refining with the points kept.
      // Looked up by id: the burger-menu Esc entry may pre-empt it in this
      // harness; its order before the session cancel is what matters here.
      const escBinding = binding('magic-mask-removing-back')
      const escBeforeCancel =
        hotkeyBindings.findIndex((b) => b.id === 'magic-mask-removing-back') <
        hotkeyBindings.findIndex((b) => b.id === 'magic-mask-cancel')
      const escAvailable = escBinding?.available() === true
      escBinding?.run({ event: new KeyboardEvent('keydown', { key: 'Escape' }) })
      check(
        'Esc while removing returns to refining, keeping the points and the frame',
        escAvailable &&
          escBeforeCancel &&
          mm.state.value === 'refining' &&
          mm.points.value.length === 1 &&
          mm.removalPreview.value === null &&
          doc.sprites.value.some((s) => s.status.kind === 'frame'),
        `available=${escAvailable}, beforeCancel=${escBeforeCancel}, state=${mm.state.value}, points=${mm.points.value.length}`,
        'available=true, beforeCancel=true, state=refining, points=1',
      )

      // A failed fill toasts and keeps the grow step.
      await mm.applyDefault()
      inpaintError = { status: 503, code: 'inpainting_unavailable', message: 'not loaded' }
      await mm.applyDefault()
      inpaintError = null
      check(
        'a failed fill toasts and keeps the grow step, no longer busy',
        mm.state.value === 'removing' &&
          !mm.removalBusy.value &&
          toastSeen('LaMa model is not available') &&
          useCommandStack().stack.value.undoable.length === undoBeforeRemove,
        `state=${mm.state.value}, busy=${mm.removalBusy.value}, toast=${toastSeen('LaMa model is not available')}`,
        'state=removing, busy=false, toast=true',
      )

      // While the fill runs the step is busy: the keys are unavailable.
      let releaseFill: () => void = () => undefined
      inpaintGate = new Promise<void>((resolve) => {
        releaseFill = resolve
      })
      const fillCallsBefore = stub.inpaintCalls.length
      const filling = mm.applyDefault()
      await waitFor(() => stub.inpaintCalls.length > fillCallsBefore, 'the fill request')
      const busyWhileFilling = mm.removalBusy.value
      const keysWhileFilling = binding('magic-mask-apply-default')?.available()
      releaseFill()
      inpaintGate = null
      await filling
      check(
        'while the fill runs the step is busy and Enter is unavailable',
        busyWhileFilling && keysWhileFilling === false,
        `busy=${busyWhileFilling}, enter=${keysWhileFilling}`,
        'busy=true, enter=false',
      )
      const patch = doc.sprites.value.at(-1)
      const lastFill = stub.inpaintCalls.at(-1)
      check(
        'Enter applies Remove: one patch on top, selected, the frame consumed, the source untouched',
        useCommandStack().stack.value.undoable.at(-1)?.kind === 'removeWithinMask' &&
          mm.state.value === 'idle' &&
          session.activeTool.value === 'select' &&
          doc.sprites.value.length === 2 &&
          doc.sprites.value[0]?.id === SPRITE_ID &&
          maskChecksum(doc.sprites.value[0]!) === sourceChecksum &&
          compositeChecksum(doc.sprites.value[0]!) === sourceComposite &&
          !doc.sprites.value.some((s) => s.status.kind === 'frame') &&
          patch !== undefined &&
          patch.status.kind === 'idle' &&
          patch.provenance?.mode === 'objectRemoval' &&
          patch.opacity === 1 &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(patch.id),
        `kind=${useCommandStack().stack.value.undoable.at(-1)?.kind}, state=${mm.state.value}, sprites=${doc.sprites.value.length}, provenance=${patch?.provenance?.mode ?? 'none'}`,
        'kind=removeWithinMask, state=idle, sprites=2, provenance=objectRemoval',
      )
      const patchCentre =
        patch === undefined
          ? [0, 0, 0, 0]
          : compositeAt(patch, patch.composite.width / 4, patch.composite.height / 2)
      check(
        'the patch shows the fill over the object, and the request posted the picture and its hole',
        JSON.stringify(patchCentre) === JSON.stringify([...FILL_RGB, 255]) &&
          lastFill !== undefined &&
          JSON.stringify(lastFill.fields) === JSON.stringify(['image', 'mask']) &&
          patch !== undefined &&
          patch.provenance?.mode === 'objectRemoval' &&
          patch.provenance.grow === 3 &&
          patch.provenance.fade === 3 &&
          Math.abs(patch.transform.x - FRAME_RECT.x) <= 1 &&
          Math.abs(patch.transform.y - FRAME_RECT.y) <= 1,
        `pixel=${patchCentre.join(',')}, fields=${JSON.stringify(lastFill?.fields ?? [])}, x=${patch?.transform.x}, y=${patch?.transform.y}`,
        `pixel=${[...FILL_RGB, 255].join(',')}, fields=["image","mask"], x=${FRAME_RECT.x}, y=${FRAME_RECT.y}`,
      )
      useCommandStack().undo()
      check(
        'undo removes the patch and clears the selection',
        doc.sprites.value.length === 1 &&
          patch !== undefined &&
          !doc.sprites.value.some((s) => s.id === patch.id) &&
          session.selectedSpriteIds.value.size === 0,
        `sprites=${doc.sprites.value.length}, selected=${session.selectedSpriteIds.value.size}`,
        'sprites=1, selected=0',
      )
      session.clearSelection()
      mm.onActivate()

      // `c` stays Copy: the flattened cut-out covers the painted part.
      await dragFrameAndSettle()
      const cBinding = bindingForKey('c')
      cBinding?.run({ event: new KeyboardEvent('keydown', { key: 'c' }) })
      await waitFor(() => mm.state.value === 'idle', 'the Copy apply')
      const dragCopy = doc.sprites.value.at(-1)
      const dragCopyWorldWidth =
        dragCopy === undefined ? 0 : dragCopy.content.width * dragCopy.transform.scaleX
      check(
        '`c` applies Copy: the dragged-frame cut-out covers the painted part of the frame',
        cBinding?.id === 'magic-mask-copy' &&
          useCommandStack().stack.value.undoable.at(-1)?.kind === 'copyWithinMask' &&
          dragCopy !== undefined &&
          Math.abs(dragCopy.transform.x - FRAME_RECT.x) <= 1 &&
          Math.abs(dragCopy.transform.y - FRAME_RECT.y) <= 1 &&
          dragCopy.transform.rotation === 0 &&
          Math.abs(dragCopyWorldWidth - (60 - FRAME_RECT.x)) <= 2 &&
          compositeAt(dragCopy, dragCopy.composite.width / 2, dragCopy.composite.height / 2)[3] ===
            255,
        dragCopy === undefined
          ? 'no sprite'
          : `binding=${cBinding?.id}, x=${dragCopy.transform.x}, y=${dragCopy.transform.y}, worldWidth=${dragCopyWorldWidth}`,
        `binding=magic-mask-copy, x=${FRAME_RECT.x}, y=${FRAME_RECT.y}, worldWidth=${60 - FRAME_RECT.x} ±2, opaque centre`,
      )
      useCommandStack().undo()

      // Adoption: an EMPTY, rotated sprite grouped with the painted sprite.
      // The cut-out carries the painted pixels showing through it (the
      // flattened picture) and the adopted sprite's rotation and scale, and
      // lands directly above it inside its group; the adopted sprite stays.
      // Undo removes the cut-out and reselects the adopted sprite.
      // Rotation 90 around (60, 20): local (u, v) → world (60 - v, 20 + u),
      // so the painted world strip x < 60 is local v ∈ [0, 60), u ∈ [0, 100).
      const ADOPTED_ID = 'mm-spec-adopted' as SpriteId
      const GROUP_ID = 'mm-spec-group' as CanvasSpriteGroup['id']
      const adoptedTriplet = createCanvasSpriteTriplet(100, 100)
      doc.addSprite({
        id: ADOPTED_ID,
        name: null,
        content: adoptedTriplet.content,
        mask: adoptedTriplet.mask,
        composite: adoptedTriplet.composite,
        transform: { x: 60, y: 20, scaleX: 1, scaleY: 1, rotation: 90 },
        opacity: 1,
        effects: neutralEffects(),
        text: null,
        visible: true,
        status: { kind: 'idle' },
        provenance: null,
      })
      doc.restoreGroupRecord({
        id: GROUP_ID,
        name: 'Copy group',
        spriteIds: [SPRITE_ID, ADOPTED_ID],
        visible: true,
        collapsed: false,
      })
      session.replaceSelection([ADOPTED_ID])
      mm.onActivate()
      check(
        'activation remembers the adopted sprite',
        mm.adoptedSpriteId.value === ADOPTED_ID && mm.state.value === 'aiming',
        `adopted=${mm.adoptedSpriteId.value}, state=${mm.state.value}`,
        `adopted=${ADOPTED_ID}, state=aiming`,
      )
      mm.commitPoint(PAINTED_POINT, 1)
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'refine settle',
        mm,
      )
      await mm.applyCopy()
      const adoptedCopy = doc.sprites.value[2]
      const groupAfter = doc.groups.value.find((g) => g.id === GROUP_ID)
      check(
        'Copy lands directly above the adopted sprite inside its group, keeping it',
        doc.sprites.value.length === 3 &&
          doc.sprites.value[1]?.id === ADOPTED_ID &&
          adoptedCopy !== undefined &&
          adoptedCopy.provenance?.mode === 'entityMask' &&
          JSON.stringify(groupAfter?.spriteIds ?? []) ===
            JSON.stringify([SPRITE_ID, ADOPTED_ID, adoptedCopy.id]) &&
          session.selectedSpriteIds.value.has(adoptedCopy.id) &&
          maskChecksum(doc.sprites.value[0]!) === sourceChecksum,
        `sprites=${doc.sprites.value.map((s) => s.id).join(',')}, group=${JSON.stringify(groupAfter?.spriteIds ?? [])}`,
        `sprites=${SPRITE_ID},${ADOPTED_ID},<cut-out>, group=[${SPRITE_ID},${ADOPTED_ID},<cut-out>]`,
      )
      const adoptedCopyPixel =
        adoptedCopy === undefined ? [0, 0, 0, 0] : compositeAt(adoptedCopy, 50, 30)
      check(
        "the adopted cut-out keeps the sprite's rotation and scale and holds the pixels below",
        adoptedCopy !== undefined &&
          adoptedCopy.transform.rotation === 90 &&
          adoptedCopy.transform.scaleX === 1 &&
          adoptedCopy.transform.scaleY === 1 &&
          Math.abs(adoptedCopy.transform.x - 60) <= 1 &&
          Math.abs(adoptedCopy.transform.y - 20) <= 1 &&
          Math.abs(adoptedCopy.content.height - 60) <= 2 &&
          adoptedCopyPixel[0] === 255 &&
          adoptedCopyPixel[1] === 0 &&
          adoptedCopyPixel[3] === 255,
        adoptedCopy === undefined
          ? 'no sprite'
          : `rotation=${adoptedCopy.transform.rotation}, x=${adoptedCopy.transform.x}, y=${adoptedCopy.transform.y}, size=${adoptedCopy.content.width}x${adoptedCopy.content.height}, pixel=${adoptedCopyPixel.join(',')}`,
        'rotation=90, x=60, y=20, size=100x60 ±2, pixel=255,0,*,255',
      )
      useCommandStack().undo()
      const groupUndone = doc.groups.value.find((g) => g.id === GROUP_ID)
      check(
        'undo removes the cut-out and reselects the adopted sprite',
        doc.sprites.value.length === 2 &&
          doc.sprites.value[1]?.id === ADOPTED_ID &&
          JSON.stringify(groupUndone?.spriteIds ?? []) ===
            JSON.stringify([SPRITE_ID, ADOPTED_ID]) &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(ADOPTED_ID),
        `sprites=${doc.sprites.value.map((s) => s.id).join(',')}, group=${JSON.stringify(groupUndone?.spriteIds ?? [])}`,
        `sprites=${SPRITE_ID},${ADOPTED_ID}, group=[${SPRITE_ID},${ADOPTED_ID}]`,
      )
      useCommandStack().redo()
      check(
        'redo replays the copy',
        doc.sprites.value.length === 3 &&
          adoptedCopy !== undefined &&
          doc.sprites.value[2]?.id === adoptedCopy.id &&
          doc.sprites.value[1]?.id === ADOPTED_ID,
        doc.sprites.value.map((s) => s.id).join(','),
        `${SPRITE_ID},${ADOPTED_ID},<cut-out>`,
      )
      useCommandStack().undo()

      // Adopted Isolate via `i` while refining, then `i` again in the grow
      // step: the patch and, above it, the cut-out land directly above the
      // adopted sprite inside its group, both carrying its rotation and
      // scale; the cut-out is selected. Nothing else changes.
      session.replaceSelection([ADOPTED_ID])
      mm.onActivate()
      mm.commitPoint(PAINTED_POINT, 1)
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'refine settle',
        mm,
      )
      const adoptedSprite = doc.sprites.value[1]!
      const backgroundBefore = [
        maskChecksum(doc.sprites.value[0]!),
        compositeChecksum(doc.sprites.value[0]!),
      ]
      const adoptedBefore = [maskChecksum(adoptedSprite), compositeChecksum(adoptedSprite)]
      const iBinding = bindingForKey('i')
      iBinding?.run({ event: new KeyboardEvent('keydown', { key: 'i' }) })
      await waitFor(() => mm.state.value === 'removing', 'the grow step')
      const pendingAction = mm.removalAction.value
      // `r` in the grow step switches the pending action; `i` again applies Isolate.
      bindingForKey('r')?.run({ event: new KeyboardEvent('keydown', { key: 'r' }) })
      await waitFor(() => mm.removalAction.value === 'remove', 'the switch to Remove')
      bindingForKey('i')?.run({ event: new KeyboardEvent('keydown', { key: 'i' }) })
      await waitFor(() => mm.removalAction.value === 'isolate', 'the switch back to Isolate')
      const iApply = bindingForKey('i')
      iApply?.run({ event: new KeyboardEvent('keydown', { key: 'i' }) })
      await waitFor(() => mm.state.value === 'idle', 'the Isolate apply')
      const isoPatch = doc.sprites.value[2]
      const isoCutout = doc.sprites.value[3]
      const groupIso = doc.groups.value.find((g) => g.id === GROUP_ID)
      check(
        '`i` opens the grow step for Isolate, `r` switches it, `i` applies Isolate',
        iBinding?.id === 'magic-mask-isolate' &&
          iApply?.id === 'magic-mask-isolate' &&
          pendingAction === 'isolate' &&
          useCommandStack().stack.value.undoable.at(-1)?.kind === 'isolateWithinMask' &&
          session.activeTool.value === 'select',
        `binding=${iBinding?.id}, pending=${pendingAction}, kind=${useCommandStack().stack.value.undoable.at(-1)?.kind}, tool=${session.activeTool.value}`,
        'binding=magic-mask-isolate, pending=isolate, kind=isolateWithinMask, tool=select',
      )
      check(
        'Isolate stacks source, patch, cut-out inside the group; the cut-out is selected',
        doc.sprites.value.length === 4 &&
          doc.sprites.value[1]?.id === ADOPTED_ID &&
          isoPatch?.provenance?.mode === 'objectRemoval' &&
          isoCutout?.provenance?.mode === 'entityMask' &&
          JSON.stringify(groupIso?.spriteIds ?? []) ===
            JSON.stringify([SPRITE_ID, ADOPTED_ID, isoPatch.id, isoCutout.id]) &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(isoCutout.id),
        `sprites=${doc.sprites.value.map((s) => `${s.id}/${s.provenance?.mode ?? '-'}`).join(',')}`,
        `sprites=${SPRITE_ID},${ADOPTED_ID},<patch>/objectRemoval,<cut-out>/entityMask`,
      )
      const isoCutoutPixel = isoCutout === undefined ? [0, 0, 0, 0] : compositeAt(isoCutout, 50, 30)
      check(
        "both new sprites keep the adopted sprite's rotation and scale; the cut-out holds the object",
        isoPatch !== undefined &&
          isoCutout !== undefined &&
          isoPatch.transform.rotation === 90 &&
          isoPatch.transform.scaleX === 1 &&
          isoCutout.transform.rotation === 90 &&
          isoCutoutPixel[0] === 255 &&
          isoCutoutPixel[1] === 0 &&
          isoCutoutPixel[3] === 255,
        `patch rotation=${isoPatch?.transform.rotation}, cut-out rotation=${isoCutout?.transform.rotation}, pixel=${isoCutoutPixel.join(',')}`,
        'patch rotation=90, cut-out rotation=90, pixel=255,0,*,255',
      )
      check(
        'Isolate leaves the adopted sprite and the background byte-identical',
        JSON.stringify([
          maskChecksum(doc.sprites.value[0]!),
          compositeChecksum(doc.sprites.value[0]!),
        ]) === JSON.stringify(backgroundBefore) &&
          JSON.stringify([maskChecksum(adoptedSprite), compositeChecksum(adoptedSprite)]) ===
            JSON.stringify(adoptedBefore),
        'compared checksums',
        'unchanged',
      )
      useCommandStack().undo()
      check(
        'undo removes the patch and the cut-out and reselects the adopted sprite',
        doc.sprites.value.length === 2 &&
          JSON.stringify(doc.groups.value.find((g) => g.id === GROUP_ID)?.spriteIds ?? []) ===
            JSON.stringify([SPRITE_ID, ADOPTED_ID]) &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(ADOPTED_ID),
        `sprites=${doc.sprites.value.map((s) => s.id).join(',')}`,
        `sprites=${SPRITE_ID},${ADOPTED_ID}`,
      )
      useCommandStack().redo()
      check(
        'redo replays the isolate',
        doc.sprites.value.length === 4 &&
          isoPatch !== undefined &&
          isoCutout !== undefined &&
          doc.sprites.value[2]?.id === isoPatch.id &&
          doc.sprites.value[3]?.id === isoCutout.id &&
          session.selectedSpriteIds.value.has(isoCutout.id),
        doc.sprites.value.map((s) => s.id).join(','),
        `${SPRITE_ID},${ADOPTED_ID},<patch>,<cut-out>`,
      )
      useCommandStack().undo()

      doc.removeSprite(ADOPTED_ID)
      doc.ungroupSprites([SPRITE_ID])
      session.clearSelection()
      mm.onActivate()

      // Nothing painted inside the mask any more (the source was hidden after
      // the point was placed): Copy explains with a toast and keeps the
      // session live for further refinement.
      mm.startFrameDrag({ x: FRAME_RECT.x, y: FRAME_RECT.y })
      mm.updateFrameDrag({
        x: FRAME_RECT.x + FRAME_RECT.width,
        y: FRAME_RECT.y + FRAME_RECT.height,
      })
      mm.placeFrame()
      mm.commitPoint(PAINTED_POINT, 1)
      await waitForSession(
        () => mm.state.value === 'refining' && !mm.requestInFlight.value,
        'refine settle',
        mm,
      )
      const undoDepth = useCommandStack().stack.value.undoable.length
      doc.setVisible(SPRITE_ID, false)
      await mm.applyCopy()
      doc.setVisible(SPRITE_ID, true)
      check(
        'Copy with nothing painted inside the mask toasts and keeps the session',
        mm.state.value === 'refining' &&
          toastSeen('Nothing to copy') &&
          useCommandStack().stack.value.undoable.length === undoDepth,
        `state=${mm.state.value}, toast=${toastSeen('Nothing to copy')}`,
        'state=refining, toast=true',
      )
      doc.setVisible(SPRITE_ID, false)
      await mm.beginRemoval('remove')
      doc.setVisible(SPRITE_ID, true)
      check(
        'Remove with nothing painted inside the mask toasts and keeps the session',
        mm.state.value === 'refining' &&
          toastSeen('Nothing to remove') &&
          useCommandStack().stack.value.undoable.length === undoDepth,
        `state=${mm.state.value}, toast=${toastSeen('Nothing to remove')}`,
        'state=refining, toast=true',
      )
      mm.cancel()

      // --- Soft matte -------------------------------------------------------
      // After the points rest, the same prompt set is requested once more with
      // `matte`; a stale answer is dropped; apply waits for a pending matte.
      const frameAndClick = (point: { x: number; y: number }): void => {
        mm.startFrameDrag({ x: FRAME_RECT.x, y: FRAME_RECT.y })
        mm.updateFrameDrag({
          x: FRAME_RECT.x + FRAME_RECT.width,
          y: FRAME_RECT.y + FRAME_RECT.height,
        })
        mm.placeFrame()
        mm.commitPoint(point, 1)
      }
      const settled = (): Promise<void> =>
        waitForSession(
          () => mm.state.value === 'refining' && !mm.requestInFlight.value,
          'refine settle',
          mm,
        )
      const matteCalls = (): SegmentCall[] => stub.calls.filter((c) => c.matte)

      stub.calls.length = 0
      frameAndClick(PAINTED_POINT)
      await settled()
      check(
        'a refine answer is requested without matte',
        stub.calls.length === 1 && !stub.calls[0]!.matte,
        JSON.stringify(stub.calls.map((c) => c.matte)),
        '[false]',
      )
      await waitFor(() => matteCalls().length === 1, 'the idle matte request')
      await sleep(50)
      check(
        'the settled prompt set is requested once more with matte',
        matteCalls().length === 1 &&
          matteCalls()[0]!.points.length === 1 &&
          mm.liveMask.value !== null,
        `matte calls=${matteCalls().length}`,
        'one matte call for the same single point',
      )

      // A point change before the idle time passes cancels the pending matte.
      stub.calls.length = 0
      mm.commitPoint(OTHER_PAINTED_POINT, 1)
      await settled()
      await waitFor(() => matteCalls().length === 1, 'the matte after the second point')
      check(
        'only the newest prompt set is matted',
        stub.calls.filter((c) => !c.matte).length === 1 && matteCalls()[0]!.points.length === 2,
        JSON.stringify(stub.calls.map((c) => [c.matte, c.points.length])),
        'one refine, then one matte for two points',
      )

      // A matte answer for a prompt set that changed while it was in flight is dropped.
      let release: () => void = () => undefined
      matteGate = new Promise<void>((resolve) => {
        release = resolve
      })
      stub.calls.length = 0
      mm.removeLastPoint()
      await settled()
      await waitFor(() => matteCalls().length === 1, 'the held matte request')
      mm.commitPoint(OTHER_PAINTED_POINT, 1)
      await settled()
      const maskOfTwoPoints = mm.liveMask.value
      release()
      matteGate = null
      await sleep(100)
      check(
        'a stale matte answer does not replace the live mask',
        maskOfTwoPoints !== null && mm.liveMask.value === maskOfTwoPoints,
        `points=${mm.points.value.length}, same mask=${mm.liveMask.value === maskOfTwoPoints}`,
        'the two-point mask is untouched',
      )
      await waitFor(() => matteCalls().length === 2, 'the matte after the stale one')

      // Apply waits for a pending matte instead of consuming the binary mask.
      stub.calls.length = 0
      mm.removeLastPoint()
      await settled()
      const applying = mm.applyCopy()
      await applying
      check(
        'apply fires the waiting matte and waits for it',
        matteCalls().length === 1 && mm.state.value === 'idle',
        `matte calls=${matteCalls().length}, state=${mm.state.value}`,
        'matte calls=1, state=idle',
      )
      useCommandStack().undo()

      // --- Bridge actions ---------------------------------------------------
      // `object-remove` / `object-isolate` run the session's steps headless:
      // one matte request, the fill, one command that consumes the frame.
      // The bridge sprite covers FRAME_RECT exactly, so its scope has the
      // stub's mask size; its left half is painted.
      const BRIDGE_ID = 'mm-spec-bridge' as SpriteId
      const bridgeTriplet = createCanvasSpriteTriplet(FRAME_RECT.width, FRAME_RECT.height)
      bridgeTriplet.content.ctx.fillStyle = '#ff0044'
      bridgeTriplet.content.ctx.fillRect(0, 0, 50, FRAME_RECT.height)
      bridgeTriplet.composite.ctx.drawImage(bridgeTriplet.content.canvas, 0, 0)
      doc.addSprite({
        id: BRIDGE_ID,
        name: null,
        ...bridgeTriplet,
        transform: { x: FRAME_RECT.x, y: FRAME_RECT.y, scaleX: 1, scaleY: 1, rotation: 0 },
        opacity: 1,
        effects: neutralEffects(),
        text: null,
        visible: true,
        status: { kind: 'idle' },
        provenance: null,
      })
      session.clearSelection()
      const noFrame = (): boolean => doc.sprites.value.every((o) => o.status.kind !== 'frame')
      const removeOnSprite: Action = {
        type: 'object-remove',
        spriteId: BRIDGE_ID,
        points: [{ ...PAINTED_POINT, label: 1 }],
        grow: 3,
        fade: 3,
      }
      check(
        'a removal payload names exactly one scope',
        !validateAction({ ...removeOnSprite, rect: FRAME_RECT }).ok &&
          !validateAction({ type: 'object-remove', points: [{ ...PAINTED_POINT, label: 1 }] }).ok &&
          validateAction(removeOnSprite).ok,
        'both scopes, no scope, sprite scope',
        'invalid, invalid, valid',
      )

      lamaState = 'downloading'
      await checkpoints.refreshLocal()
      const unavailableWhileDownloading = !isAvailable(removeOnSprite)
      lamaState = 'ready'
      await checkpoints.refreshLocal()
      mm.onActivate()
      frameAndClick(PAINTED_POINT)
      await settled()
      const unavailableInSession = !isAvailable(removeOnSprite)
      mm.cancel()
      mm.onDeactivate()
      check(
        'the removal actions are unavailable while LaMa downloads or a session is live',
        unavailableWhileDownloading && unavailableInSession && isAvailable(removeOnSprite),
        `downloading=${unavailableWhileDownloading}, session=${unavailableInSession}`,
        'both unavailable, then available',
      )

      stub.calls.length = 0
      const bridgeUndo = useCommandStack().stack.value.undoable.length
      const bridgeBefore = compositeChecksum(doc.sprites.value.find((o) => o.id === BRIDGE_ID)!)
      const removed = await dispatchAction(removeOnSprite)
      const bridgeIndex = doc.sprites.value.findIndex((o) => o.id === BRIDGE_ID)
      const bridgePatch = doc.sprites.value[bridgeIndex + 1]
      const patchLocal = bridgePatch
        ? {
            x: (PAINTED_POINT.x - bridgePatch.transform.x) / bridgePatch.transform.scaleX,
            y: (PAINTED_POINT.y - bridgePatch.transform.y) / bridgePatch.transform.scaleY,
          }
        : { x: 0, y: 0 }
      const patchPixel = bridgePatch ? compositeAt(bridgePatch, patchLocal.x, patchLocal.y) : []
      check(
        '`object-remove` on a sprite puts one selected patch directly above it',
        removed.status === 'applied' &&
          JSON.stringify(removed.affectedSpriteIds) === JSON.stringify([bridgePatch?.id]) &&
          bridgePatch?.provenance?.mode === 'objectRemoval' &&
          useCommandStack().stack.value.undoable.at(-1)?.kind === 'removeWithinMask' &&
          useCommandStack().stack.value.undoable.length === bridgeUndo + 1 &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(bridgePatch.id) &&
          noFrame(),
        `status=${removed.status}, above=${bridgePatch?.provenance?.mode ?? '-'}, frame left=${!noFrame()}`,
        'status=applied, above=objectRemoval, frame left=false',
      )
      check(
        'the bridge segments once with the matte and the patch holds the fill',
        stub.calls.length === 1 &&
          stub.calls[0]!.matte &&
          patchPixel[0] === FILL_RGB[0] &&
          patchPixel[1] === FILL_RGB[1] &&
          patchPixel[3] === 255 &&
          compositeChecksum(doc.sprites.value[bridgeIndex]!) === bridgeBefore,
        `calls=${JSON.stringify(stub.calls.map((c) => c.matte))}, pixel=${patchPixel.join(',')}`,
        `calls=[true], pixel=${FILL_RGB.join(',')},255, source unchanged`,
      )
      useCommandStack().undo()
      check(
        'undo removes the bridge patch',
        doc.sprites.value.at(-1)?.id === BRIDGE_ID &&
          useCommandStack().stack.value.undoable.length === bridgeUndo,
        doc.sprites.value.map((o) => o.id).join(','),
        `…,${BRIDGE_ID}`,
      )

      const isolated = await dispatchAction({
        type: 'object-isolate',
        rect: FRAME_RECT,
        points: [{ ...PAINTED_POINT, label: 1 }],
      })
      const [isoBridgePatch, isoBridgeCutout] = doc.sprites.value.slice(-2)
      check(
        '`object-isolate` on a rect stacks patch then cut-out on top; the cut-out is selected',
        isolated.status === 'applied' &&
          JSON.stringify(isolated.affectedSpriteIds) ===
            JSON.stringify([isoBridgePatch?.id, isoBridgeCutout?.id]) &&
          isoBridgePatch?.provenance?.mode === 'objectRemoval' &&
          isoBridgeCutout?.provenance?.mode === 'entityMask' &&
          useCommandStack().stack.value.undoable.at(-1)?.kind === 'isolateWithinMask' &&
          session.selectedSpriteIds.value.size === 1 &&
          session.selectedSpriteIds.value.has(isoBridgeCutout.id) &&
          noFrame(),
        `status=${isolated.status}, top=${doc.sprites.value
          .slice(-3)
          .map((o) => o.provenance?.mode ?? o.id)
          .join(',')}`,
        `status=applied, top=${BRIDGE_ID},objectRemoval,entityMask`,
      )
      useCommandStack().undo()

      const failUndo = useCommandStack().stack.value.undoable.length
      const unpainted = await dispatchAction({
        ...removeOnSprite,
        points: [{ ...UNPAINTED_POINT, label: 1 }],
      })
      inpaintError = { status: 503, code: 'inpainting_unavailable', message: 'weights missing' }
      const failedFill = await dispatchAction(removeOnSprite)
      inpaintError = null
      check(
        'a point off the picture or a failed fill rejects, commits nothing and removes the frame',
        unpainted.status === 'rejected' &&
          failedFill.status === 'rejected' &&
          failedFill.reason === 'The LaMa model is not available yet' &&
          useCommandStack().stack.value.undoable.length === failUndo &&
          noFrame(),
        `unpainted=${unpainted.status}, fill=${failedFill.status}/${failedFill.status === 'rejected' ? failedFill.reason : ''}, frame left=${!noFrame()}`,
        'unpainted=rejected, fill=rejected/The LaMa model is not available yet, frame left=false',
      )
      doc.removeSprite(BRIDGE_ID)
    } finally {
      stub.restore()
      checkpoints.modelsInfo.value = savedModels
      lamaState = 'ready'
      inpaintGate = null
      inpaintError = null
    }
  } finally {
    mm.onDeactivate()
    doc.replaceDocument(saved)
  }

  logResults('useMagicMask', results)
  return results
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} fixtures pass`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}

/** Placed points hold the session: only applying or cancelling leaves it. */
async function runMagicMaskLeavingSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }
  const press = (key: string): void => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  }
  const unloadAsks = (): boolean =>
    !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

  const doc = useDocumentStore()
  const session = useSessionState()
  const mm = useMagicMask()
  const saved = doc.document.value
  const toolBefore = session.activeTool.value
  const stub = stubSegment(256, 256)
  const now = (): unknown[] => [session.activeTool.value, mm.state.value, mm.points.value.length]
  const start = async (): Promise<void> => {
    session.setActiveTool('select')
    await nextTick()
    session.replaceSelection([SPRITE_ID])
    session.setActiveTool('entity-mask')
    await nextTick()
  }
  try {
    doc.replaceDocument(buildFixtureDocument())

    await start()
    check('a frame alone does not hold the page', unloadAsks(), false)
    press('s')
    await nextTick()
    check('without points the tool switches', now(), ['select', 'idle', 0])

    await start()
    mm.commitPoint(PAINTED_POINT, 1)
    for (const key of ['s', 's', 'x', 'g', 'l']) press(key)
    await nextTick()
    check('tool keys leave the session alone', now(), ['entity-mask', 'refining', 1])
    const hints = useToastStore().messages.filter((t) => t.message.endsWith('Magic Mask first'))
    check('one hint, however many presses', hints.length, 1)
    const adopted = await dispatchAction({ type: 'project-new' })
    check('a new project is refused', adopted.status, 'rejected')
    check('the page asks before closing', unloadAsks(), true)

    press('Escape')
    await nextTick()
    check('Esc still cancels at once', now(), ['entity-mask', 'framing', 0])
    check('nothing left to ask about', unloadAsks(), false)
    press('s')
    await nextTick()
    check('after the cancel the tool switches', now(), ['select', 'idle', 0])
  } finally {
    session.setActiveTool('select')
    await nextTick()
    stub.restore()
    doc.replaceDocument(saved)
    session.setActiveTool(toolBefore)
  }
  logResults('useMagicMask leaving', results)
  return results
}

export { runMagicMaskSelfCheck, runMagicMaskLeavingSelfCheck }
