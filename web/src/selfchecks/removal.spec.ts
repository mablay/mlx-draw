// src/selfchecks/removal.spec.ts
//
// Object-removal builder self-check (@doc docs/backend/inpainting.md): on a
// rotated, scaled target holding a hard disc, the hole posted to the
// backend is exactly change > 0, the patch's mask is the change mask, the
// patch lands at the target's world placement, nothing shows outside the
// fade, the posted picture is the flattened crop, a band reaching the
// target's edge is reported as clipped, the live preview sits where the
// patch lands, and a fill at the wrong size is refused. Also the `/inpaint`
// transport: a multipart POST answering a blob, and the typed error
// envelope.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
// `fetch` is stubbed; no backend needs to be running.

import { buildChangeMask, surfaceUserMask } from '@/canvas/changeMask'
import { neutralEffects } from '@/canvas/effects'
import { spriteWorldTransform } from '@/canvas/geometry'
import { BackendError } from '@/backend/base'
import { inpaintFill } from '@/backend/inpaint'
import {
  DEFAULT_REMOVAL_SETTINGS,
  buildRemovalPatch,
  planRemoval,
  prepareRemoval,
  removalBasis,
  removalPreview,
  removeRequest,
  type RemovalBasis,
  type RemovalPlan,
} from '@/tools/removal'
import type { CanvasSprite, Document, RasterSurface, SpriteId } from '@/types/canvas'
import { emptyFixtureDocument } from './fixture'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'

const W = 200
const H = 160
const FRAME = { x: 0, y: 0, width: 400, height: 400 }

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectNear(actual: number, expected: number, tol: number, label: string): void {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${label}: actual ${actual}, expected ${expected} ± ${tol}`)
  }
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

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

/** A picture whose every pixel is distinct enough to catch an offset. */
function picture(): RasterSurface {
  const s = createSurface(W, H)
  const image = s.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      image.data[i] = x
      image.data[i + 1] = y
      image.data[i + 2] = 90
      image.data[i + 3] = 255
    }
  }
  s.ctx.putImageData(image, 0, 0)
  return s
}

/** A hard disc stencil (white, alpha 255 inside). */
function discStencil(cx: number, cy: number, r: number): RasterSurface {
  const s = createSurface(W, H)
  const image = s.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
        const i = (y * W + x) * 4
        image.data.fill(255, i, i + 4)
      }
    }
  }
  s.ctx.putImageData(image, 0, 0)
  return s
}

function target(): CanvasSprite {
  const content = picture()
  const mask = createSurface(W, H)
  mask.ctx.fillStyle = '#fff'
  mask.ctx.fillRect(0, 0, W, H)
  const composite = createSurface(W, H)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: 'removal-target' as SpriteId,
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

function basisAt(cx: number, cy: number, r: number): RemovalBasis {
  const t = target()
  const basis = removalBasis(t, FRAME, picture(), discStencil(cx, cy, r))
  if (!basis) throw new Error('basis is null')
  return basis
}

function planOf(basis: RemovalBasis, grow: number, fade: number): RemovalPlan {
  const plan = planRemoval(basis, { grow, fade })
  if (!plan) throw new Error('plan is null')
  return plan
}

async function decode(blob: Blob): Promise<RasterSurface> {
  const bitmap = await createImageBitmap(blob)
  const s = createSurface(bitmap.width, bitmap.height)
  s.ctx.drawImage(bitmap, 0, 0)
  bitmap.close()
  return s
}

function pixels(s: RasterSurface): Uint8ClampedArray {
  return s.ctx.getImageData(0, 0, s.width, s.height).data
}

/** A solid fill PNG at `width`×`height`, as the backend would answer. */
async function solidFill(width: number, height: number): Promise<Blob> {
  const s = createSurface(width, height)
  s.ctx.fillStyle = 'rgb(10, 200, 30)'
  s.ctx.fillRect(0, 0, width, height)
  return new Promise((resolve, reject) =>
    s.canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode'))), 'image/png'),
  )
}

type Check = [name: string, fn: () => void | Promise<void>]

function builderChecks(): Check[] {
  // Disc radius 30 at (100, 80): longer side 61, so grow 3 % ≈ 1.8 px and
  // fade 10 % ≈ 6.1 px; the band ends well inside the 200×160 target.
  const settings = { grow: 3, fade: 10 }
  return [
    [
      'the defaults are grow 3 %, fade 3 %',
      () => {
        expectEq(DEFAULT_REMOVAL_SETTINGS, { grow: 3, fade: 3 }, 'defaults')
      },
    ],

    [
      'the change mask matches the whole-raster build, and the hole is change > 0',
      async () => {
        const basis = basisAt(100, 80, 30)
        const plan = planOf(basis, settings.grow, settings.fade)
        const whole = buildChangeMask(
          surfaceUserMask(basis.stencil),
          W,
          H,
          {
            ...settings,
            protect: false,
            edge: 0,
          },
          0,
        )
        const { hole } = await removeRequest(plan)
        const holePx = pixels(await decode(hole))
        const { crop } = plan
        let mismatches = 0
        let holeCount = 0
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const expected = whole.values[y * W + x] ?? 0
            const rx = x - plan.region.x
            const ry = y - plan.region.y
            const inRegion = rx >= 0 && ry >= 0 && rx < plan.region.width && ry < plan.region.height
            const got = inRegion ? (plan.change.values[ry * plan.region.width + rx] ?? 0) : 0
            if (Math.abs(got - expected) > 1e-6) mismatches++
            const cx = x - crop.x
            const cy = y - crop.y
            if (cx < 0 || cy < 0 || cx >= crop.width || cy >= crop.height) {
              if (expected > 0) mismatches++
              continue
            }
            const posted = (holePx[(cy * crop.width + cx) * 4 + 3] ?? 0) > 0
            if (posted) holeCount++
            if (posted !== expected > 0) mismatches++
          }
        }
        expectEq(mismatches, 0, 'pixels where the hole or the change mask disagree')
        if (holeCount < Math.PI * 30 * 30) throw new Error(`hole too small: ${holeCount}`)
        expectEq(plan.clipped, false, 'band fits')
      },
    ],

    [
      'the crop is the hole plus 1.5× the object box, clamped to the target',
      () => {
        const basis = basisAt(100, 80, 10)
        const plan = planOf(basis, 0, 0)
        // object 21×21 at (90, 70); hole = object with no band
        expectEq(plan.hole, { x: 90, y: 70, width: 21, height: 21 }, 'hole')
        const pad = 1.5 * 21
        expectEq(
          plan.crop,
          {
            x: Math.floor(90 - pad),
            y: Math.floor(70 - pad),
            width: Math.ceil(90 + 21 + pad) - Math.floor(90 - pad),
            height: Math.ceil(70 + 21 + pad) - Math.floor(70 - pad),
          },
          'crop',
        )
        const edge = planOf(basisAt(20, 20, 15), 0, 0)
        expectEq([edge.crop.x, edge.crop.y], [0, 0], 'clamped at the top-left')
      },
    ],

    [
      'the posted picture is the flattened crop',
      async () => {
        const basis = basisAt(100, 80, 30)
        const plan = planOf(basis, settings.grow, settings.fade)
        const { image } = await removeRequest(plan)
        const got = await decode(image)
        expectEq([got.width, got.height], [plan.crop.width, plan.crop.height], 'size')
        const px = pixels(got)
        const at = (x: number, y: number) => {
          const i = (y * got.width + x) * 4
          return [px[i], px[i + 1], px[i + 2], px[i + 3]]
        }
        expectEq(at(0, 0), [plan.crop.x, plan.crop.y, 90, 255], 'top-left')
        expectEq(
          at(got.width - 1, got.height - 1),
          [plan.crop.x + got.width - 1, plan.crop.y + got.height - 1, 90, 255],
          'bottom-right',
        )
      },
    ],

    [
      'the patch: fill inside, the fade as mask, nothing outside, at the target placement',
      async () => {
        const basis = basisAt(100, 80, 30)
        const plan = planOf(basis, settings.grow, settings.fade)
        const patch = await buildRemovalPatch(
          plan,
          await solidFill(plan.crop.width, plan.crop.height),
        )
        const { hole, region, change } = plan
        expectEq([patch.content.width, patch.content.height], [hole.width, hole.height], 'size')
        expectEq(
          patch.provenance,
          { mode: 'objectRemoval', frame: FRAME, ...settings },
          'provenance',
        )
        expectEq(patch.status, { kind: 'idle' }, 'idle')
        expectEq(patch.opacity, 1, 'opacity')

        const mask = pixels(patch.mask)
        const composite = pixels(patch.composite)
        const content = pixels(patch.content)
        let maskOff = 0
        let leaks = 0
        for (let y = 0; y < hole.height; y++) {
          for (let x = 0; x < hole.width; x++) {
            const v =
              change.values[(y + hole.y - region.y) * region.width + (x + hole.x - region.x)] ?? 0
            const i = (y * hole.width + x) * 4
            const a = mask[i + 3] ?? 0
            const expected = v > 0 ? Math.max(1, Math.round(v * 255)) : 0
            if (a !== expected) maskOff++
            if (v === 0 && (composite[i + 3] ?? 0) !== 0) leaks++
          }
        }
        expectEq(maskOff, 0, 'mask pixels off the change mask')
        expectEq(leaks, 0, 'composite pixels visible outside the fade')
        expectEq([content[0], content[1], content[2]], [10, 200, 30], 'content is the fill')

        // World placement: the patch's local origin is the target's local hole corner.
        const t = basis.target
        const expectedWorld = spriteWorldTransform(t).point({ x: hole.x, y: hole.y })
        expectNear(patch.transform.x, expectedWorld.x, 1e-6, 'x')
        expectNear(patch.transform.y, expectedWorld.y, 1e-6, 'y')
        expectEq(
          [patch.transform.scaleX, patch.transform.scaleY, patch.transform.rotation],
          [t.transform.scaleX, t.transform.scaleY, t.transform.rotation],
          'scale and rotation',
        )
        const far = spriteWorldTransform(patch).point({ x: hole.width, y: hole.height })
        const farExpected = spriteWorldTransform(t).point({
          x: hole.x + hole.width,
          y: hole.y + hole.height,
        })
        expectNear(far.x, farExpected.x, 1e-6, 'far corner x')
        expectNear(far.y, farExpected.y, 1e-6, 'far corner y')
      },
    ],

    [
      'a fill at the wrong size is refused',
      async () => {
        const plan = planOf(basisAt(100, 80, 30), 3, 3)
        let message = ''
        try {
          await buildRemovalPatch(plan, await solidFill(plan.crop.width + 1, plan.crop.height))
        } catch (error) {
          message = throwMessage(error)
        }
        if (!message.includes('expected')) throw new Error(`not refused: "${message}"`)
      },
    ],

    [
      'a band reaching the target edge is reported as clipped',
      () => {
        const basis = basisAt(12, 80, 10)
        expectEq(planOf(basis, 3, 3).clipped, false, 'a small band fits')
        expectEq(planOf(basis, 20, 20).clipped, true, 'a wide band is clipped')
        expectEq(removalPreview(basis, { grow: 20, fade: 20 }).clipped, true, 'the preview agrees')
      },
    ],

    [
      'the preview sits where the patch mask lands',
      () => {
        const basis = basisAt(100, 80, 30)
        const plan = planOf(basis, settings.grow, settings.fade)
        const preview = removalPreview(basis, settings)
        if (Math.max(preview.mask.width, preview.mask.height) > 256)
          throw new Error('preview too large')
        const t = spriteWorldTransform(basis.target)
        const origin = t.point({ x: plan.region.x, y: plan.region.y })
        expectNear(preview.transform.x, origin.x, 1e-6, 'x')
        expectNear(preview.transform.y, origin.y, 1e-6, 'y')
        expectNear(
          preview.transform.scaleX * preview.mask.width,
          basis.target.transform.scaleX * plan.region.width,
          1e-6,
          'width in the world',
        )
        expectEq(preview.transform.rotation, basis.target.transform.rotation, 'rotation')
      },
    ],

    [
      'an empty stencil gives no basis',
      () => {
        expectEq(removalBasis(target(), FRAME, picture(), createSurface(W, H)), null, 'basis')
      },
    ],
  ]
}

/**
 * `prepareRemoval` on a real document: the target below a transparent
 * frame sprite, the scope covering the target, and a live mask (grayscale
 * luminance, as decoded) holding a white disc.
 */
function prepareChecks(): Check[] {
  return [
    [
      'prepareRemoval flattens the scope into the target space and stencils the disc',
      () => {
        const t = target()
        t.transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
        const frame = target()
        frame.id = 'removal-frame' as SpriteId
        frame.transform = { ...t.transform }
        for (const s of [frame.content, frame.mask, frame.composite]) {
          s.ctx.clearRect(0, 0, W, H)
        }
        const doc: Document = { ...emptyFixtureDocument(), sprites: [t, frame] }
        const live = createSurface(W, H)
        live.ctx.fillStyle = '#000'
        live.ctx.fillRect(0, 0, W, H)
        live.ctx.fillStyle = '#fff'
        live.ctx.beginPath()
        live.ctx.arc(100, 80, 30, 0, Math.PI * 2)
        live.ctx.fill()
        const rect = { x: 0, y: 0, width: W, height: H }
        const basis = prepareRemoval(
          doc,
          { surface: picture(), rect },
          { surface: live, crop: { x: 70, y: 50, width: 61, height: 61 }, width: W, height: H },
          frame.id,
          t,
        )
        if (!basis) throw new Error('basis is null')
        expectEq(basis.frame, rect, 'frame')
        for (const [got, want, label] of [
          [basis.object.x, 70, 'x'],
          [basis.object.y, 50, 'y'],
          [basis.object.width, 61, 'width'],
          [basis.object.height, 61, 'height'],
        ] as const) {
          expectNear(got, want, 1, `object ${label}`)
        }
        const px = basis.flattened.ctx.getImageData(150, 20, 1, 1).data
        expectEq([...px], [150, 20, 90, 255], 'flattened pixel')
      },
    ],
  ]
}

function transportChecks(): Check[] {
  const png = () => new Blob([new Uint8Array([1])], { type: 'image/png' })
  return [
    [
      'inpaint is a multipart POST to /inpaint answering the blob',
      async () => {
        const answer = new Blob([new Uint8Array([7, 8])], { type: 'image/png' })
        const seen: { url: string; method: string; fields: string[] }[] = []
        const restore = stubFetch((url, init) => {
          const form = init?.body instanceof FormData ? init.body : new FormData()
          seen.push({ url, method: init?.method ?? 'GET', fields: [...form.keys()] })
          return { ok: true, status: 200, blob: () => Promise.resolve(answer) } as Response
        })
        try {
          const got = await inpaintFill(png(), png())
          expectEq(got === answer, true, 'answer blob')
          expectEq(seen.length, 1, 'one request')
          expectEq(new URL(seen[0]?.url ?? '').pathname, '/inpaint', 'path')
          expectEq(seen[0]?.method, 'POST', 'method')
          expectEq(seen[0]?.fields, ['image', 'mask'], 'fields')
        } finally {
          restore()
        }
      },
    ],

    [
      'a 503 envelope surfaces as a typed BackendError',
      async () => {
        const restore = stubFetch(() =>
          jsonResponse(503, { error: { code: 'inpainting_unavailable', message: 'not ready' } }),
        )
        try {
          let error: unknown = null
          try {
            await inpaintFill(png(), png())
          } catch (e) {
            error = e
          }
          expectEq(error instanceof BackendError, true, 'typed')
          expectEq((error as BackendError).code, 'inpainting_unavailable', 'code')
        } finally {
          restore()
        }
      },
    ],
  ]
}

export async function runRemovalSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  // One at a time: the transport checks stub the global fetch.
  for (const [name, fn] of [...builderChecks(), ...prepareChecks(), ...transportChecks()])
    await assert(name, fn)
  return results
}
