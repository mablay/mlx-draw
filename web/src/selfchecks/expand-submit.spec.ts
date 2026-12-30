// src/selfchecks/expand-submit.spec.ts
//
// Self-check fixtures for the Expand submission: the request (variant
// replace, the change mask always uploaded, the full schedule, never
// feather, start sigma, auto-colour or grow; extract and mask at the
// render size), the result sprite (the kept window's size, placed so the
// frame lies where the source's rect plus the extension lies in the world,
// directly above the source; its mask fully set inside the frame and the
// share of the edge pixels beyond the frame cleared), preview and final
// frames cut to the window, the extract kept unchanged outside the hole,
// the provenance (variant, extension), the session frame used by the
// job-redraw action, the refusals that send nothing (zero frame, a frame
// already covered by the picture), and undo removing the result while the
// source stays untouched. The job transport is stubbed (fetch, WebSocket,
// frame decode); no backend needed.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'
import { dispatchAction } from '@/application/actions'
import { expandExtract } from '@/canvas/expandMask'
import { planExpand, type ExpandPlan } from '@/canvas/expandPlan'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useJobsStore } from '@/composables/useJobsStore'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type {
  CanvasSprite,
  GenerationParams,
  SpriteId,
  SpriteMargins,
  Transform,
} from '@/types/canvas'
import { DEFAULT_EFFORT } from '@/types/canvas'

const PARAMS: GenerationParams = {
  prompt: 'a meadow under the sky',
  seed: 11,
  seedMode: 'fixed',
  model: 'test-model',
  // Refine settings that an Expand submission must never send.
  retainPercent: 50,
  paddingPercent: 10,
  autoColor: true,
  band: { grow: 2, fade: 2, protect: true, edge: 1 },
}

const FORBIDDEN = ['feather', 'start_sigma', 'auto_color', 'grow'] as const
/** The colour the stubbed backend draws into the hole. */
const HOLE_RGB = [20, 200, 60] as const

const IDENTITY: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }

/** An opaque sprite of one colour. */
function opaque(id: string, width: number, height: number, transform: Transform, color: string) {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = color
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.content.markDirty()
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

/** An opaque sprite with a horizontal gradient, so a misplaced cut shows. */
function gradient(id: string, width: number, height: number, transform: Transform): CanvasSprite {
  const s = opaque(id, width, height, transform, 'black')
  const g = s.content.ctx.createLinearGradient(0, 0, width, height)
  g.addColorStop(0, 'rgb(200, 40, 40)')
  g.addColorStop(1, 'rgb(40, 40, 200)')
  s.content.ctx.fillStyle = g
  s.content.ctx.fillRect(0, 0, width, height)
  s.content.markDirty()
  compositeThroughMask(s.content, s.mask, s.composite)
  return s
}

interface Captured {
  params: Record<string, unknown>
  hasMask: boolean
  extractDims: { width: number; height: number }
  maskDims: { width: number; height: number } | null
}

/** The frame the stubbed backend streams: the extract it was sent, the hole painted over. */
interface FrameSource {
  canvas: HTMLCanvasElement | null
}

/** Run `body` with only `sprites` in the document and the transport stubbed. */
async function withFixture(
  sprites: CanvasSprite[],
  body: (posts: Captured[], frame: FrameSource) => Promise<void>,
): Promise<void> {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoDepth = stack.stack.value.undoable.length
  const prefsSnapshot = prefs.lastGenerationParams.value
  const sfwSnapshot = prefs.sfwMode.value
  prefs.sfwMode.value = false
  const posts: Captured[] = []
  const pending: Promise<void>[] = []
  const frame: FrameSource = { canvas: null }
  const originalDecode = globalThis.createImageBitmap
  // The fake socket's frames carry a one-byte payload: decode those to the
  // prepared frame; everything else (the posted PNGs) decodes for real.
  globalThis.createImageBitmap = ((source: ImageBitmapSource) => {
    if (source instanceof Blob && source.size === 1 && frame.canvas) {
      return originalDecode(frame.canvas)
    }
    return originalDecode(source)
  }) as typeof createImageBitmap
  const blobDims = async (blob: Blob) => {
    const bitmap = await originalDecode(blob)
    const dims = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return dims
  }
  const restoreFetch = stubFetch((url, init) => {
    if (init?.method !== 'POST' || !url.endsWith('/jobs')) return jsonResponse(503, {})
    const form = init.body as FormData
    const extract = form.get('extract_png') as Blob
    const mask = form.get('mask_png') as Blob | null
    pending.push(
      (async () => {
        posts.push({
          params: JSON.parse(String(form.get('params'))) as Record<string, unknown>,
          hasMask: mask !== null,
          extractDims: await blobDims(extract),
          maskDims: mask ? await blobDims(mask) : null,
        })
      })(),
    )
    return jsonResponse(200, { job_id: 'expand-spec-job' })
  })
  const restoreWs = stubWebSocket()
  doc.sprites.value.length = 0
  for (const s of sprites) doc.addSprite(s)
  try {
    await body(posts, frame)
    await Promise.all(pending)
  } finally {
    for (const ws of FakeWebSocket.instances) {
      ws.serverOpen()
      ws.serverText({ type: 'cancelled' })
    }
    while (stack.stack.value.undoable.length > undoDepth) stack.undo()
    restoreWs()
    restoreFetch()
    globalThis.createImageBitmap = originalDecode
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
    session.replaceSelection(selectionSnapshot)
    prefs.lastGenerationParams.value = prefsSnapshot
    prefs.sfwMode.value = sfwSnapshot
  }
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function near(a: { x: number; y: number }, b: { x: number; y: number }, tol = 0.5): boolean {
  return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol
}

/** The backend's answer, stubbed: the extract sent, with the hole painted `HOLE_RGB`. */
function backendFrame(filled: HTMLCanvasElement, maskValues: Float32Array): HTMLCanvasElement {
  const out = createRasterSurface(filled.width, filled.height)
  out.ctx.drawImage(filled, 0, 0)
  const image = out.ctx.getImageData(0, 0, filled.width, filled.height)
  for (let i = 0; i < maskValues.length; i++) {
    if ((maskValues[i] ?? 0) <= 0) continue
    image.data[i * 4] = HOLE_RGB[0]
    image.data[i * 4 + 1] = HOLE_RGB[1]
    image.data[i * 4 + 2] = HOLE_RGB[2]
    image.data[i * 4 + 3] = 255
  }
  out.ctx.putImageData(image, 0, 0)
  return out.canvas
}

/** Streams one preview and the final frame on the newest fake socket. */
async function streamFrames(): Promise<void> {
  const ws = FakeWebSocket.instances.at(-1)
  ws?.serverOpen()
  ws?.serverFrame(0x00)
  await flush()
  ws?.serverText({
    type: 'done',
    token_counts: { prompt: { clip_l: 3, clip_bigg: 3 }, negative: { clip_l: 0, clip_bigg: 0 } },
    step_seconds: [0.5],
  })
  ws?.serverFrame(0x01)
  await flush()
}

export async function runExpandSubmitSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: unknown, expected: unknown): void {
    results.push({ name, pass, actual: JSON.stringify(actual), expected: JSON.stringify(expected) })
  }

  const cases: {
    label: string
    source: () => CanvasSprite
    extension: SpriteMargins
    withNeighbour?: boolean
  }[] = [
    {
      label: 'both axes',
      source: () => gradient('expand-src', 300, 200, { ...IDENTITY, x: 100, y: 80 }),
      extension: { left: 0, top: 0, right: 170, bottom: 45 },
    },
    {
      label: 'one axis, rotated and scaled',
      source: () =>
        gradient('expand-src', 240, 320, { x: 300, y: 50, scaleX: 0.7, scaleY: 0.7, rotation: 25 }),
      extension: { left: 90, top: 0, right: 37, bottom: 0 },
      withNeighbour: true,
    },
    {
      label: 'cropped, rotated and scaled',
      source: () =>
        gradient('expand-src', 300, 200, { x: 300, y: 50, scaleX: 0.7, scaleY: 0.7, rotation: 25 }),
      extension: { left: -120, top: -30, right: 170, bottom: 0 },
    },
  ]

  for (const c of cases) {
    const source = c.source()
    // Another sprite reaching into the new area: picture, kept.
    const neighbour = opaque('expand-neighbour', 40, 40, { ...IDENTITY, x: 225, y: 80 }, 'orange')
    const sprites = c.withNeighbour ? [neighbour, source] : [source]
    await withFixture(sprites, async (posts, frame) => {
      const doc = useDocumentStore()
      const planned = planExpand(source.content.width, source.content.height, c.extension)
      if (!planned.ok) {
        check(`${c.label}: plans`, false, planned.reason, 'ok')
        return
      }
      const plan: ExpandPlan = planned.plan
      const expected = expandExtract(doc.document.value, source.id, plan)
      if (!expected.ok) {
        check(`${c.label}: has a hole`, false, expected.reason, 'ok')
        return
      }
      const { filled, mask } = expected.extract
      frame.canvas = backendFrame(filled.canvas, mask.values)
      const sourcePixels = source.content.ctx.getImageData(
        0,
        0,
        source.content.width,
        source.content.height,
      ).data

      const jobs = useJobsStore()
      const submission = await jobs.submitExpand(source.id, PARAMS, c.extension)
      await flush()
      check(`${c.label}: submitted`, submission.submitted, submission.submitted, true)
      if (!submission.submitted) return
      await flush()
      const post = posts[0]
      check(`${c.label}: one job posted`, posts.length === 1, posts.length, 1)
      if (!post) return

      const p = post.params
      check(
        `${c.label}: redraw mode with the replace variant`,
        p.mode === 'redraw' && p.variant === 'replace',
        { mode: p.mode, variant: p.variant },
        { mode: 'redraw', variant: 'replace' },
      )
      const sent = FORBIDDEN.filter((name) => name in p)
      check(`${c.label}: no forbidden fields`, sent.length === 0, sent, [])
      const steps = (p.schedule as { steps?: number } | undefined)?.steps
      check(`${c.label}: default effort`, steps === DEFAULT_EFFORT, steps, DEFAULT_EFFORT)
      check(`${c.label}: mask uploaded`, post.hasMask, post.hasMask, true)
      check(
        `${c.label}: extract and mask at the render size`,
        JSON.stringify(post.extractDims) === JSON.stringify(plan.render) &&
          JSON.stringify(post.maskDims) === JSON.stringify(plan.render),
        { extract: post.extractDims, mask: post.maskDims },
        plan.render,
      )

      const result = doc.sprites.value.find((s) => s.id === submission.spriteId)
      if (!result) {
        check(`${c.label}: result sprite exists`, false, 'missing', 'present')
        return
      }
      const win = plan.window
      check(
        `${c.label}: result at the window's size`,
        result.content.width === win.width && result.content.height === win.height,
        { width: result.content.width, height: result.content.height },
        { width: win.width, height: win.height },
      )
      const ids = doc.sprites.value.map((s) => s.id)
      check(
        `${c.label}: result directly above the source`,
        ids.indexOf(result.id) === ids.indexOf(source.id) + 1,
        ids,
        'source, result',
      )

      // The frame's corners (the source's rect plus the extension) lie
      // where the result's window places them: the frame starts the
      // cleared share of a pixel inside the window.
      const e = plan.extension
      const clear = plan.windowClear
      const src = spriteWorldTransform(source)
      const res = spriteWorldTransform(result)
      const corners = [
        [src.point({ x: -e.left, y: -e.top }), res.point({ x: clear.left, y: clear.top })],
        [
          src.point({ x: source.content.width + e.right, y: source.content.height + e.bottom }),
          res.point({ x: win.width - clear.right, y: win.height - clear.bottom }),
        ],
      ] as const
      check(
        `${c.label}: result covers the frame in the world`,
        corners.every(([a, b]) => near(a, b)),
        corners.map(([, b]) => b),
        corners.map(([a]) => a),
      )

      // Mask: fully set inside the frame; the edge rows and columns keep
      // only the share inside the frame.
      const alpha = result.mask.ctx.getImageData(0, 0, win.width, win.height).data
      let wrong = 0
      for (let y = 0; y < win.height; y++) {
        for (let x = 0; x < win.width; x++) {
          let keep = 1
          if (x === 0) keep *= 1 - clear.left
          if (x === win.width - 1) keep *= 1 - clear.right
          if (y === 0) keep *= 1 - clear.top
          if (y === win.height - 1) keep *= 1 - clear.bottom
          const a = alpha[(y * win.width + x) * 4 + 3] ?? 0
          if (Math.abs(a - Math.round(255 * keep)) > 1) wrong++
        }
      }
      check(`${c.label}: mask set inside the frame, cleared beyond it`, wrong === 0, wrong, 0)

      const prov = result.provenance
      const recorded =
        prov && prov.mode === 'redraw'
          ? {
              variant: prov.variant,
              expand: prov.expand,
              parent: prov.parentSpriteId,
              effort: prov.effort,
              band: prov.band,
              retain: prov.retainPercent,
              padding: prov.padding,
            }
          : null
      check(
        `${c.label}: provenance records the variant and the extension`,
        recorded !== null &&
          recorded.variant === 'expand' &&
          JSON.stringify(recorded.expand) === JSON.stringify(e) &&
          recorded.parent === source.id &&
          recorded.effort === DEFAULT_EFFORT &&
          recorded.band === undefined &&
          recorded.retain === undefined &&
          recorded.padding === undefined,
        recorded,
        { variant: 'expand', expand: e, parent: source.id, effort: DEFAULT_EFFORT },
      )
      const label = jobs.activeJob.value?.variant
      check(`${c.label}: the active job carries the variant`, label === 'expand', label, 'expand')

      // Frames are cut to the window; outside the hole the result shows
      // exactly the extract, inside it what the backend drew.
      await streamFrames()
      const after = doc.sprites.value.find((s) => s.id === submission.spriteId)
      const settledDims = after
        ? { width: after.content.width, height: after.content.height, status: after.status.kind }
        : null
      check(
        `${c.label}: final frame cut to the window`,
        settledDims?.width === win.width &&
          settledDims.height === win.height &&
          settledDims.status === 'idle',
        settledDims,
        { width: win.width, height: win.height, status: 'idle' },
      )
      if (after) {
        const got = after.content.ctx.getImageData(0, 0, win.width, win.height).data
        const sentPixels = filled.ctx.getImageData(win.x, win.y, win.width, win.height).data
        let keptDiff = 0
        let holeWrong = 0
        let keptPixels = 0
        let holePixels = 0
        for (let y = 0; y < win.height; y++) {
          for (let x = 0; x < win.width; x++) {
            const o = (y * win.width + x) * 4
            const v = mask.values[(win.y + y) * mask.width + win.x + x] ?? 0
            if (v > 0) {
              holePixels++
              const d = Math.max(
                Math.abs((got[o] ?? 0) - HOLE_RGB[0]),
                Math.abs((got[o + 1] ?? 0) - HOLE_RGB[1]),
                Math.abs((got[o + 2] ?? 0) - HOLE_RGB[2]),
              )
              if (d > 2) holeWrong++
            } else {
              keptPixels++
              for (let k = 0; k < 3; k++) {
                keptDiff = Math.max(
                  keptDiff,
                  Math.abs((got[o + k] ?? 0) - (sentPixels[o + k] ?? 0)),
                )
              }
            }
          }
        }
        check(
          `${c.label}: extract unchanged outside the hole`,
          keptPixels > 0 && keptDiff <= 2,
          { keptPixels, keptDiff },
          'keptPixels > 0, keptDiff <= 2',
        )
        check(
          `${c.label}: the hole shows what was drawn`,
          holePixels > 0 && holeWrong === 0,
          { holePixels, holeWrong },
          'holePixels > 0, holeWrong 0',
        )
      }
      const settlement = await Promise.race([
        submission.settled,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ])
      check(
        `${c.label}: settles completed`,
        settlement?.terminal === 'completed',
        settlement?.terminal ?? 'unsettled',
        'completed',
      )

      const unchanged = source.content.ctx
        .getImageData(0, 0, source.content.width, source.content.height)
        .data.every((v, i) => v === sourcePixels[i])
      check(`${c.label}: the source is untouched`, unchanged, unchanged, true)

      useCommandStack().undo()
      const gone = !doc.sprites.value.some((s) => s.id === submission.spriteId)
      check(`${c.label}: undo removes the result`, gone, gone, true)
    })
  }

  // The job-redraw action without `expand` runs the session frame.
  {
    const source = gradient('expand-action-src', 200, 200, IDENTITY)
    await withFixture([source], async (posts) => {
      const session = useSessionState()
      session.replaceSelection([source.id])
      await nextTick()
      const frame = { left: 0, top: 50, right: 0, bottom: 150 }
      useExpandFrame().setExtension(source.id, frame)
      const planned = planExpand(200, 200, frame)
      const dispatched = dispatchAction({
        type: 'job-redraw',
        spriteIds: [source.id],
        params: PARAMS,
        variant: 'expand',
      })
      await flush()
      await Promise.resolve()
      const post = posts[0]
      check(
        'action: the session frame is submitted',
        planned.ok &&
          post !== undefined &&
          JSON.stringify(post.extractDims) === JSON.stringify(planned.plan.render),
        post?.extractDims ?? null,
        planned.ok ? planned.plan.render : null,
      )
      const ws = FakeWebSocket.instances.at(-1)
      ws?.serverOpen()
      ws?.serverText({ type: 'cancelled' })
      const outcome = await dispatched
      check('action: settles applied', outcome.status === 'applied', outcome.status, 'applied')
    })
  }

  // Refusals send nothing.
  const refusals: {
    label: string
    sprites: () => CanvasSprite[]
    extension: SpriteMargins
    reason: string
  }[] = [
    {
      label: 'zero frame',
      reason: 'Drag an edge of the frame outward',
      sprites: () => [gradient('expand-src', 200, 100, IDENTITY)],
      extension: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    {
      label: 'frame already covered',
      reason: 'The new frame is already covered by the picture',
      sprites: () => [
        opaque('expand-bg', 800, 600, IDENTITY, 'rgb(40, 90, 160)'),
        gradient('expand-src', 200, 100, { ...IDENTITY, x: 200, y: 200 }),
      ],
      extension: { left: 0, top: 0, right: 60, bottom: 0 },
    },
    {
      label: 'crop only',
      reason: 'Drag an edge of the frame outward',
      sprites: () => [gradient('expand-src', 200, 100, IDENTITY)],
      extension: { left: -40, top: 0, right: 0, bottom: 0 },
    },
    {
      label: 'too little picture',
      reason: 'Keep more of the picture inside the frame',
      sprites: () => [gradient('expand-src', 200, 100, IDENTITY)],
      extension: { left: -150, top: 0, right: 200, bottom: 0 },
    },
  ]
  for (const r of refusals) {
    const sprites = r.sprites()
    const source = sprites.at(-1)!
    await withFixture(sprites, async (posts) => {
      const count = useDocumentStore().sprites.value.length
      const submission = await useJobsStore().submitExpand(source.id, PARAMS, r.extension)
      await flush()
      check(`${r.label}: refused`, !submission.submitted, submission.submitted, false)
      const reason = submission.submitted ? null : submission.reason
      check(`${r.label}: refused with its reason`, reason === r.reason, reason, r.reason)
      check(`${r.label}: nothing posted`, posts.length === 0, posts.length, 0)
      const after = useDocumentStore().sprites.value.length
      check(`${r.label}: no sprite added`, after === count, after, count)
    })
  }

  return results
}
