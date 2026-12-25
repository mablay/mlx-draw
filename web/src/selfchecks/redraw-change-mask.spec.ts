// src/selfchecks/redraw-change-mask.spec.ts
//
// Redraw change-mask self-check
// (@doc docs/frontend/redraw-change-mask.md): the builder's profiles on a
// sharp disc (grow at full strength, fade as a straight ramp, a protected
// core with and without an edge, padding only at the border), a mask that
// is nowhere fully set (used as painted), the margins a clipped band needs,
// the exact distance transform against brute force; what a single-sprite
// redraw posts — a change mask for a shaped sprite, the plain feather for a
// full-rect one, nothing at all for an empty mask; an extended redraw (the
// extract, the posted mask and the result cover the grown rect, the result
// keeps every source pixel's world place, the source is untouched); and
// Extend as a session (it ends when the target changes, and when the
// redraw it fed settles).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { bandFitMargins, buildChangeMask, distanceTo, paddingPx } from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import { dispatchAction } from '@/application/actions'
import { useCommandStack } from '@/composables/useCommandStack'
import { useRedrawExtension } from '@/composables/useRedrawExtension'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { neutralEffects } from '@/canvas/effects'
import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'
import {
  DEFAULT_REDRAW_BAND,
  type CanvasSprite,
  type GenerationParams,
  type RasterSurface,
  type RedrawBand,
  type SpriteId,
} from '@/types/canvas'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectNear(actual: number, expected: number, tol: number, label: string): void {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${label}: actual ${actual}, expected ${expected} ± ${tol}`)
  }
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(
  results: CheckResult[],
): (name: string, fn: () => void | Promise<void>) => Promise<void> {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
}

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

/** A sharp disc: 1 inside radius r (centre cx, cy), 0 outside. */
function disc(w: number, h: number, cx: number, cy: number, r: number, value = 1): Float32Array {
  const out = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) out[y * w + x] = value
    }
  }
  return out
}

function band(patch: Partial<RedrawBand>): RedrawBand {
  return { ...DEFAULT_REDRAW_BAND, ...patch }
}

const W = 200
const H = 200
// Disc radius 50 at the centre: the fully set region's longer side is 101.
const LONGER = 101

function at(values: Float32Array, x: number, y: number): number {
  return values[y * W + x] ?? NaN
}

function sprite(id: string, w: number, h: number, maskDisc: boolean): CanvasSprite {
  const content = createSurface(w, h)
  content.ctx.fillStyle = 'rgb(200, 40, 40)'
  content.ctx.fillRect(0, 0, w, h)
  const mask = createSurface(w, h)
  mask.ctx.fillStyle = '#fff'
  if (maskDisc) {
    mask.ctx.beginPath()
    mask.ctx.arc(w / 2, h / 2, Math.min(w, h) / 4, 0, Math.PI * 2)
    mask.ctx.fill()
  } else {
    mask.ctx.fillRect(0, 0, w, h)
  }
  const composite = createSurface(w, h)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 40, y: 30, scaleX: 1.5, scaleY: 1.5, rotation: 30 },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function builderChecks(assert: ReturnType<typeof makeAssert>): Promise<void>[] {
  const user = disc(W, H, 100, 100, 50)
  return [
    assert('plain band: the change mask is the user mask', () => {
      const m = buildChangeMask(user, W, H, band({}), 0)
      expectEq(at(m.values, 100, 100), 1, 'inside')
      expectEq(at(m.values, 160, 100), 0, 'outside')
      expectEq(m.max, 1, 'max')
      expectEq(m.fullRect, false, 'shaped mask')
    }),

    assert('grow is full strength, fade a straight ramp to zero', () => {
      // grow 10 % → 10.1 px, fade 20 % → 20.2 px, measured from the disc edge (x = 150)
      const m = buildChangeMask(user, W, H, band({ grow: 10, fade: 20 }), 0)
      const grow = 0.1 * LONGER
      const fade = 0.2 * LONGER
      expectEq(at(m.values, 150 + 10, 100), 1, 'inside grow')
      const d = 10 + 10 // 20 px from the edge: halfway-ish into the fade
      expectNear(at(m.values, 150 + d, 100), 1 - (d - grow) / fade, 1e-5, 'fade ramp')
      expectEq(at(m.values, 150 + 31, 100), 0, 'past grow + fade')
    }),

    assert('protected interior: zero deep inside, a ramp up to the edge', () => {
      const m = buildChangeMask(user, W, H, band({ protect: true, edge: 10, fade: 10 }), 0)
      expectEq(at(m.values, 100, 100), 0, 'centre kept')
      const edge = 0.1 * LONGER
      const flags = new Uint8Array(W * H)
      for (let i = 0; i < flags.length; i++) flags[i] = (user[i] ?? 0) >= 1 ? 1 : 0
      const dIn = distanceTo(flags, 0, W, H)
      const d = at(dIn, 145, 100)
      expectEq(d > 0 && d < edge, true, 'x = 145 lies on the inward ramp')
      expectNear(at(m.values, 145, 100), 1 - d / edge, 1e-5, 'inward ramp')
      expectEq(at(m.values, 151, 100) > 0.8, true, 'outer band starts strong')
    }),

    assert('protected interior with no edge and no band: the mask is empty', () => {
      const m = buildChangeMask(user, W, H, band({ protect: true, edge: 0 }), 0)
      expectEq(m.max, 0, 'max')
    }),

    assert('padding acts only at the border', () => {
      const pad = 10
      const inner = buildChangeMask(user, W, H, band({ grow: 5 }), pad)
      const plain = buildChangeMask(user, W, H, band({ grow: 5 }), 0)
      expectEq(at(inner.values, 100, 100), at(plain.values, 100, 100), 'interior unchanged')
      const full = buildChangeMask(new Float32Array(W * H).fill(1), W, H, band({}), pad)
      const px = paddingPx(pad, W, H)
      expectEq(full.fullRect, true, 'full rect')
      expectNear(at(full.values, 0, 100), 1 / px, 1e-6, 'border pixel: first ramp step')
      expectNear(at(full.values, 0, 0), (1 / px) ** 2, 1e-6, 'corner multiplies')
      expectEq(at(full.values, 100, 100), 1, 'centre')
    }),

    assert('a mask nowhere fully set is used as painted', () => {
      const faint = disc(W, H, 100, 100, 50, 0.4)
      const m = buildChangeMask(faint, W, H, band({ grow: 10, fade: 10 }), 0)
      expectNear(m.max, 0.4, 1e-6, 'max capped at the mask')
      expectEq(at(m.values, 160, 100), 0, 'no band')
    }),

    assert('a band crossing the rect reports the margins it needs', () => {
      // disc touching the right border: edge at x = 199
      const right = disc(W, H, 149, 100, 50)
      const m = buildChangeMask(right, W, H, band({ grow: 10 }), 0)
      expectEq(m.margins.left, 0, 'left fits')
      expectEq(m.margins.right, Math.ceil(0.1 * LONGER), 'right needs the grow width')
      const fits = buildChangeMask(user, W, H, band({ grow: 10 }), 0)
      expectEq(fits.margins, { left: 0, top: 0, right: 0, bottom: 0 }, 'centred band fits')
    }),

    assert('distance transform is exact (against brute force)', () => {
      const w = 23
      const h = 17
      const flags = new Uint8Array(w * h)
      let seed = 7
      for (let i = 0; i < flags.length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        flags[i] = seed % 11 === 0 ? 1 : 0
      }
      const d = distanceTo(flags, 1, w, h)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let best = Infinity
          for (let j = 0; j < h; j++) {
            for (let i = 0; i < w; i++) {
              if (flags[j * w + i] === 1) best = Math.min(best, Math.hypot(i - x, j - y))
            }
          }
          expectNear(d[y * w + x] ?? NaN, best, 1e-4, `(${x}, ${y})`)
        }
      }
    }),
  ]
}

export async function runRedrawChangeMaskSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  await Promise.all(builderChecks(assert))

  const doc = useDocumentStore()
  const stack = useCommandStack()
  const spritesSnapshot = [...doc.sprites.value]
  const undoDepth = stack.stack.value.undoable.length

  try {
    await assert(
      'an extended redraw covers the grown rect and leaves the source untouched',
      async () => {
        const posts: FormData[] = []
        const restoreFetch = stubFetch((_url, init) => {
          if (init?.method !== 'POST') return jsonResponse(503, {})
          if (init.body instanceof FormData) posts.push(init.body)
          return jsonResponse(200, { job_id: 'extend-spec-job' })
        })
        const restoreWs = stubWebSocket()
        try {
          doc.sprites.value.length = 0
          // Disc of radius 75 at the centre of 400x300: a 60 % band reaches
          // past the top and bottom edges, not the sides.
          const s = sprite('ext-a', 400, 300, true)
          doc.addSprite(s)
          const live = (): CanvasSprite => doc.sprites.value.find((o) => o.id === s.id)!
          const contentBefore = live().content
          const maskBefore = live().mask
          const transformBefore = { ...live().transform }
          const params: GenerationParams = {
            prompt: 'p',
            seed: 1,
            seedMode: 'fixed',
            model: 'test-model',
            paddingPercent: 0,
            band: band({ grow: 30, fade: 30 }),
          }
          const margins = bandFitMargins(live(), band({ grow: 30, fade: 30 }), 0)
          if (!margins) throw new Error('the band should be clipped')
          expectEq([margins.left, margins.right], [0, 0], 'no side margins')
          if (margins.top <= 0 || margins.bottom <= 0) throw new Error('top and bottom margins')

          const opened = FakeWebSocket.instances.length
          const submission = await useJobsStore().submitRedraw(s.id, params, { extend: true })
          if (!submission.submitted) throw new Error(submission.reason)
          for (let i = 0; i < 200 && FakeWebSocket.instances.length === opened; i++) {
            await new Promise((r) => setTimeout(r, 5))
          }
          const result = doc.sprites.value.find((o) => o.id === submission.spriteId)!
          const fullW = 400
          const fullH = 300 + margins.top + margins.bottom
          expectNear(
            result.content.width / result.content.height,
            fullW / fullH,
            0.02,
            "the result has the grown rect's aspect",
          )
          // A source pixel lands at the same world point in the result.
          const local = { x: 200, y: 150 }
          const fromSource = spriteWorldTransform(live()).point(local)
          const fromResult = spriteWorldTransform(result).point({
            x: ((local.x + margins.left) * result.content.width) / fullW,
            y: ((local.y + margins.top) * result.content.height) / fullH,
          })
          expectNear(fromResult.x, fromSource.x, 0.5, 'world x kept')
          expectNear(fromResult.y, fromSource.y, 0.5, 'world y kept')
          // The grown rect's top row lies outside the source: no source mask.
          expectEq(
            result.mask.ctx.getImageData(result.mask.width / 2, 0, 1, 1).data[3] ?? -1,
            0,
            'margin is outside the source mask',
          )
          expectEq(posts.at(-1)?.has('mask_png'), true, 'the grown change mask is posted')

          expectEq(live().content === contentBefore, true, 'source content untouched')
          expectEq(live().mask === maskBefore, true, 'source mask untouched')
          expectEq([live().content.width, live().content.height], [400, 300], 'source size kept')
          expectEq({ ...live().transform }, transformBefore, 'source transform kept')

          FakeWebSocket.instances.at(-1)?.serverOpen()
          stack.undo()
          FakeWebSocket.instances.at(-1)?.serverText({ type: 'cancelled' })
          for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
        } finally {
          restoreWs()
          restoreFetch()
        }
      },
    )

    await assert(
      'Extend is a session: the target changing or its redraw settling ends it',
      async () => {
        const restoreFetch = stubFetch((_url, init) => {
          if (init?.method !== 'POST') return jsonResponse(503, {})
          return jsonResponse(200, { job_id: 'extend-session-job' })
        })
        const restoreWs = stubWebSocket()
        const session = useSessionState()
        const prefs = useUiPrefs()
        const extension = useRedrawExtension()
        const toolBefore = session.activeTool.value
        const modeBefore = prefs.lastGenerationMode.value
        const tick = () => new Promise((r) => setTimeout(r, 0))
        try {
          doc.sprites.value.length = 0
          const a = sprite('ext-s-a', 400, 300, true)
          const b = sprite('ext-s-b', 400, 300, true)
          doc.addSprite(a)
          doc.addSprite(b)
          session.setActiveTool('generate')
          prefs.lastGenerationMode.value = 'refine'
          session.replaceSelection([a.id])

          extension.toggle(a.id)
          expectEq(extension.extendedSpriteId.value, a.id, 'extended')
          extension.toggle(a.id)
          expectEq(extension.extendedSpriteId.value, null, 'a second press undoes it')

          extension.toggle(a.id)
          session.replaceSelection([b.id])
          await tick()
          expectEq(extension.extendedSpriteId.value, null, 'selecting another sprite ends it')

          session.replaceSelection([a.id])
          extension.toggle(a.id)
          session.setActiveTool('select')
          await tick()
          expectEq(extension.extendedSpriteId.value, null, 'leaving the Generate tool ends it')

          session.setActiveTool('generate')
          session.replaceSelection([a.id])
          extension.toggle(a.id)
          const opened = FakeWebSocket.instances.length
          const dispatched = dispatchAction({
            type: 'job-redraw',
            spriteIds: [a.id],
            params: {
              prompt: 'p',
              seed: 1,
              seedMode: 'fixed',
              model: 'test-model',
              paddingPercent: 0,
              band: band({ grow: 30, fade: 30 }),
            },
          })
          for (let i = 0; i < 200 && FakeWebSocket.instances.length === opened; i++) {
            await new Promise((r) => setTimeout(r, 5))
          }
          await tick()
          // The pending result is selected now; the session must survive that.
          expectEq(extension.running.value, true, 'running while the redraw runs')
          const result = doc.sprites.value.find((o) => o.id !== a.id && o.id !== b.id)!
          if (result.content.width / result.content.height >= 400 / 300) {
            throw new Error('the session redraw was not extended')
          }
          FakeWebSocket.instances.at(-1)?.serverOpen()
          stack.undo()
          FakeWebSocket.instances.at(-1)?.serverText({ type: 'cancelled' })
          await dispatched
          expectEq(extension.extendedSpriteId.value, null, 'the settled redraw ends it')
          const source = doc.sprites.value.find((o) => o.id === a.id)!
          expectEq([source.content.width, source.content.height], [400, 300], 'source size kept')
        } finally {
          extension.end()
          session.setActiveTool(toolBefore)
          prefs.lastGenerationMode.value = modeBefore
          session.replaceSelection([])
          restoreWs()
          restoreFetch()
        }
      },
    )

    await assert(
      'a shaped sprite posts its change mask; a full rect posts the feather',
      async () => {
        const posts: FormData[] = []
        const restoreFetch = stubFetch((_url, init) => {
          if (init?.method !== 'POST') return jsonResponse(503, {})
          if (init.body instanceof FormData) posts.push(init.body)
          return jsonResponse(200, { job_id: 'mask-spec-job' })
        })
        const restoreWs = stubWebSocket()
        const jobs = useJobsStore()
        const params: GenerationParams = {
          prompt: 'p',
          seed: 1,
          seedMode: 'fixed',
          model: 'test-model',
          paddingPercent: 10,
        }
        const run = async (s: CanvasSprite, p: GenerationParams) => {
          doc.sprites.value.length = 0
          doc.addSprite(s)
          const opened = FakeWebSocket.instances.length
          const submission = await jobs.submitRedraw(s.id, p)
          if (submission.submitted) {
            // The stream opens once the POST resolves.
            for (let i = 0; i < 200 && FakeWebSocket.instances.length === opened; i++) {
              await new Promise((r) => setTimeout(r, 5))
            }
            const ws = FakeWebSocket.instances.at(-1)
            ws?.serverOpen()
            stack.undo()
            ws?.serverText({ type: 'cancelled' })
            for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
          }
          return submission
        }
        try {
          const shaped = await run(sprite('mask-a', 512, 512, true), {
            ...params,
            band: band({ grow: 5, fade: 5 }),
          })
          expectEq(shaped.submitted, true, 'shaped submitted')
          const shapedForm = posts.at(-1)!
          expectEq(shapedForm.has('mask_png'), true, 'mask uploaded')
          const shapedParams = JSON.parse(String(shapedForm.get('params'))) as Record<
            string,
            unknown
          >
          expectEq('feather' in shapedParams, false, 'no feather with a mask')

          const full = await run(sprite('mask-b', 512, 512, false), params)
          expectEq(full.submitted ? true : full.reason, true, 'full rect submitted')
          const fullForm = posts.at(-1)!
          expectEq(fullForm.has('mask_png'), false, 'no mask for a full rect')
          const fullParams = JSON.parse(String(fullForm.get('params'))) as Record<string, unknown>
          expectEq(typeof fullParams['feather'], 'number', 'feather carries the padding')

          const count = posts.length
          const empty = await run(sprite('mask-c', 512, 512, false), {
            ...params,
            band: band({ protect: true, edge: 0 }),
          })
          expectEq(empty.submitted, false, 'empty mask refused')
          expectEq(posts.length, count, 'no POST for an empty mask')
        } finally {
          restoreWs()
          restoreFetch()
        }
      },
    )
  } finally {
    while (stack.stack.value.undoable.length > undoDepth) stack.undo()
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
  }

  logResults('redraw-change-mask', results)
  return results
}
