// src/selfchecks/replace-mask.spec.ts
//
// Replace and Blend shape self-check
// (@doc docs/backend/replace.md#shapes-that-work): the builder's Replace
// profile (solid above 1 %, a 1 % margin with its 3 px floor, fading only
// outside the solid area) and Blend profile (fringe, 0.5 % strip, 3 % ring,
// 1 % fade on both sides, core kept, the 16 px floor); the crop
// (@doc docs/backend/replace.md#the-extract): the shape's box plus half its
// size per side, the aspect clamp both ways, a crop inside a large sprite
// (negative margins) and one past a small sprite, the refusals for an empty
// mask and for Blend on a mask with no edge, the reduced copy sharing the
// crop; the crop kept inside the scene (clipped to its bounds, the aspect
// bound restored without cutting the shape, the scene bounds exact and
// blind to empty sprites) and the change mask cleared where the picture is
// empty; and the extract over a crop inside a rotated sprite showing the
// right scene pixels.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { changeTintSurface, distanceTo, stripSurface } from '@/canvas/changeMask'
import { neutralEffects } from '@/canvas/effects'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask } from '@/canvas/raster'
import { extractFlattenedClip } from '@/canvas/render'
import {
  buildReplaceShapeMask,
  clearChangeWhereEmpty,
  planReplaceCrop,
  sceneBoundsInSource,
  reducedReplaceShape,
  replaceShape,
  type ReplaceCrop,
  type ReplaceShapeKind,
} from '@/canvas/replaceMask'
import { useDocumentStore } from '@/composables/useDocumentStore'
import type { CanvasSprite, Document, RasterSurface, SpriteId, Transform } from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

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

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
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

const W = 200
const H = 200
const CX = 100
const CY = 100

function at(values: Float32Array, x: number, y: number): number {
  return values[y * W + x] ?? NaN
}

/** A disc: `inner` up to radius r0, a fringe falling from 0.9 to 0.1 up to r1, 0 outside. */
function softDisc(r0: number, r1: number): Float32Array {
  const out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const r = Math.hypot(x - CX, y - CY)
      if (r <= r0) out[y * W + x] = 1
      else if (r <= r1) out[y * W + x] = 0.9 - (0.8 * (r - r0)) / Math.max(1e-6, r1 - r0)
    }
  }
  return out
}

/** A sprite whose mask is drawn by `paint` (white) over a transparent mask. */
function maskSprite(
  id: string,
  w: number,
  h: number,
  paint: (ctx: CanvasRenderingContext2D) => void,
  transform: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
): CanvasSprite {
  const content = createSurface(w, h)
  content.ctx.fillStyle = 'rgb(200, 40, 40)'
  content.ctx.fillRect(0, 0, w, h)
  const mask = createSurface(w, h)
  mask.ctx.fillStyle = '#fff'
  paint(mask.ctx)
  const composite = compositeThroughMask(content, mask, createSurface(w, h))
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform,
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function blob(cx: number, cy: number, r: number): (ctx: CanvasRenderingContext2D) => void {
  return (ctx) => {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fill()
  }
}

function plan(source: CanvasSprite, kind: ReplaceShapeKind): ReplaceCrop {
  const result = planReplaceCrop(source, kind, null)
  if (!result.ok) throw new Error(`plan refused: ${result.reason}`)
  return result.crop
}

function scenePlan(
  source: CanvasSprite,
  kind: ReplaceShapeKind,
  scene: { x0: number; y0: number; x1: number; y1: number },
): ReplaceCrop {
  const result = planReplaceCrop(source, kind, scene)
  if (!result.ok) throw new Error(`plan refused: ${result.reason}`)
  return result.crop
}

/** A plain opaque sprite of `w`×`h` at `x`, `y`, unrotated, scale 1. */
function sceneSprite(id: string, w: number, h: number, x: number, y: number): CanvasSprite {
  return maskSprite(id, w, h, (ctx) => ctx.fillRect(0, 0, w, h), {
    x,
    y,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
  })
}

function sceneChecks(assert: ReturnType<typeof makeAssert>): Promise<void>[] {
  return [
    assert('the crop is clipped to the scene', () => {
      const source = maskSprite('scene-a', 1000, 800, blob(760, 400, 30))
      const free = plan(source, 'replace')
      expectTrue(1000 + free.margins.right > 800, 'unclipped, the crop reaches past x = 800')
      const crop = scenePlan(source, 'replace', { x0: 0, y0: 0, x1: 800, y1: 800 })
      expectTrue(1000 + crop.margins.right <= 800, 'clipped at the scene edge')
      expectTrue(-crop.margins.left <= 760 - 31, 'the blob stays inside the crop')
      expectEq(
        crop.localWidth,
        source.content.width + crop.margins.left + crop.margins.right,
        'size',
      )
    }),

    assert('clipping restores the aspect bound without cutting the shape', () => {
      // A wide blob at the top edge: clipping the top half away leaves a
      // crop wider than 2:1, so its width shrinks around the blob.
      const source = maskSprite('scene-b', 1000, 800, (ctx) => ctx.fillRect(300, 0, 400, 40))
      const crop = scenePlan(source, 'replace', { x0: 0, y0: 0, x1: 1000, y1: 800 })
      const ratio = crop.localWidth / crop.localHeight
      expectTrue(-crop.margins.top >= 0, 'clipped at the top edge')
      const left = -crop.margins.left
      const right = left + crop.localWidth
      expectTrue(left <= crop.shapeBox.x0 + 1 && right >= crop.shapeBox.x1 - 1, 'shape kept')
      expectTrue(ratio <= 2 || crop.localWidth <= crop.shapeBox.x1 - crop.shapeBox.x0 + 2, 'aspect')
    }),

    assert('scene bounds: exact rects of the painted sprites, empty sprites ignored', () => {
      const bg = sceneSprite('scene-bg', 500, 400, 100.25, 50.5)
      const empty = maskSprite('scene-empty', 300, 300, blob(150, 150, 40), {
        x: -200,
        y: -200,
        scaleX: 2,
        scaleY: 2,
        rotation: 0,
      })
      empty.content.ctx.clearRect(0, 0, 300, 300)
      empty.composite.ctx.clearRect(0, 0, 300, 300)
      const doc: Document = {
        ...useDocumentStore().document.value,
        sprites: [bg, empty],
        groups: [],
      }
      const box = sceneBoundsInSource(doc, empty)
      if (!box) throw new Error('no scene')
      // The background in the empty sprite's frame: (world + 200) / 2.
      expectNear(box.x0, 150.125, 1e-6, 'x0')
      expectNear(box.y0, 125.25, 1e-6, 'y0')
      expectNear(box.x1, 400.125, 1e-6, 'x1')
      expectNear(box.y1, 325.25, 1e-6, 'y1')
      expectEq(
        sceneBoundsInSource({ ...doc, sprites: [empty] }, empty),
        null,
        'an empty sprite alone is no scene',
      )
    }),

    assert('the change mask is cleared where the picture is empty', () => {
      const values = new Float32Array(16).fill(1)
      const mask = {
        width: 4,
        height: 4,
        values,
        max: 1,
        fullRect: false,
        margins: { left: 0, top: 0, right: 0, bottom: 0 },
      }
      const extract = createSurface(4, 4)
      extract.ctx.fillStyle = '#123456'
      extract.ctx.fillRect(2, 0, 2, 4)
      const cleared = clearChangeWhereEmpty(mask, extract)
      expectEq(Array.from(cleared.values.slice(0, 4)), [0, 0, 1, 1], 'first row')
      expectEq(cleared.max, 1, 'max')
      expectEq(Array.from(values.slice(0, 4)), [1, 1, 1, 1], 'the input is not modified')
      const blank = clearChangeWhereEmpty(mask, createSurface(4, 4))
      expectTrue(blank === mask, 'no picture at all: unchanged')
      // The strip needs a fully opaque picture beneath it.
      extract.ctx.clearRect(0, 0, 4, 4)
      extract.ctx.fillStyle = 'rgba(0, 0, 0, 0.5)'
      extract.ctx.fillRect(0, 0, 2, 4)
      extract.ctx.fillStyle = '#123456'
      extract.ctx.fillRect(3, 0, 1, 4)
      const strip = new Float32Array(16).fill(0.5)
      const joined = clearChangeWhereEmpty({ ...mask, strip }, extract)
      expectEq(Array.from(joined.strip?.slice(0, 4) ?? []), [0, 0, 0, 0.5], 'strip row')
      const alone = clearChangeWhereEmpty({ ...mask, strip }, createSurface(4, 4))
      expectTrue(stripSurface(alone) === null, 'no picture at all: no strip')
    }),

    assert('Replace has a 64 px strip around its area, Blend and an empty scene none', () => {
      const source = maskSprite('strip-src', 600, 600, blob(300, 300, 90))
      const scene = { x0: 0, y0: 0, x1: 600, y1: 600 }
      const built = replaceShape(source, 'replace', scene)
      if (!built.ok) throw new Error('refused')
      const { mask } = built.shape
      const { strip, values, width, height } = mask
      if (!strip) throw new Error('no strip')
      // Along the middle row, outward from the area's right edge.
      const row = Math.floor(height / 2) * width
      let edge = width - 1
      while ((values[row + edge] ?? 0) === 0) edge--
      expectNear(strip[row + edge + 1] ?? 0, 63.5 / 64, 0.01, 'beside the area')
      expectNear(strip[row + edge + 33] ?? 0, 0.49, 0.02, 'half way')
      expectEq(strip[row + edge + 66], 0, 'past the strip')
      expectTrue(
        strip.every((v, i) => (values[i] ?? 0) === 0 || v === 1),
        'fully set inside the area, so its fade never shows',
      )
      // The tint: the area at full strength, the strip fainter, nothing past it.
      const tint = changeTintSurface(mask).ctx.getImageData(0, 0, width, height).data
      const alpha = (x: number) => tint[(row + x) * 4 + 3] ?? 0
      expectEq(alpha(Math.floor(width / 2)), 255, 'area tint')
      expectEq(alpha(edge + 10), 102, 'strip tint')
      expectEq(alpha(edge + 66), 0, 'no tint past the strip')

      const blend = replaceShape(source, 'blend', scene)
      const empty = replaceShape(source, 'replace', null)
      if (!blend.ok || !empty.ok) throw new Error('refused')
      expectTrue(stripSurface(blend.shape.mask) === null, 'Blend')
      expectTrue(stripSurface(empty.shape.mask) === null, 'no scene')
    }),
  ]
}

function builderChecks(assert: ReturnType<typeof makeAssert>): Promise<void>[] {
  return [
    assert('Replace: the solid area is every pixel above 1 %', () => {
      const user = new Float32Array(W * H)
      user[50 * W + 50] = 0.02
      user[150 * W + 150] = 0.005
      const m = buildReplaceShapeMask(user, W, H, 'replace', 100, 1)
      expectEq(at(m.values, 50, 50), 1, 'a 2 % pixel is solid')
      expectEq(at(m.values, 150, 150), 0, 'a 0.5 % pixel far from the solid area is kept')
    }),

    assert('Replace: a 1 % margin fading outward, only outside the solid area', () => {
      const user = softDisc(40, 46)
      const m = buildReplaceShapeMask(user, W, H, 'replace', 1000, 1)
      // 1 % of 1000 = 10 px, above the 3 px floor; the fringe (to r = 46) is solid.
      expectEq(at(m.values, CX + 44, CY), 1, 'the fringe is solid')
      expectNear(at(m.values, CX + 46 + 4, CY), 1 - 4 / 10, 1e-5, 'margin ramp')
      expectEq(at(m.values, CX + 46 + 10, CY), 0, 'past the margin')
      for (let i = 0; i < user.length; i++) {
        const solid = (user[i] ?? 0) > 0.01
        const v = m.values[i] ?? 0
        if (solid && v !== 1) throw new Error(`solid pixel ${i} has ${v}`)
        if (!solid && v >= 1)
          throw new Error(`pixel ${i} outside the solid area is at full strength`)
      }
    }),

    assert('Replace: the margin is at least 3 render pixels', () => {
      const user = softDisc(40, 40)
      // 1 % of 100 = 1 px: the floor gives 3 render pixels; at 0.5 render
      // pixels per mask pixel that is 6 mask pixels.
      const atRender = buildReplaceShapeMask(user, W, H, 'replace', 100, 1)
      expectNear(at(atRender.values, CX + 40 + 1, CY), 1 - 1 / 3, 1e-5, 'render size: 3 px')
      expectEq(at(atRender.values, CX + 40 + 3, CY), 0, 'render size: zero at 3 px')
      const reduced = buildReplaceShapeMask(user, W, H, 'replace', 100, 0.5)
      expectNear(at(reduced.values, CX + 40 + 3, CY), 1 - 3 / 6, 1e-5, 'reduced: 6 px')
    }),

    assert('Blend: fringe, strip, ring and both fades; the core is kept', () => {
      const user = softDisc(40, 46)
      // longer 1000: strip 5, ring 30, fade 10 (strip + ring 35 ≥ 16).
      const m = buildReplaceShapeMask(user, W, H, 'blend', 1000, 1)
      expectEq(at(m.values, CX, CY), 0, 'core centre kept')
      expectEq(at(m.values, CX + 40, CY), 1, 'strip at the core edge')
      const full = new Uint8Array(W * H)
      for (let i = 0; i < full.length; i++) full[i] = (user[i] ?? 0) >= 254 / 255 ? 1 : 0
      const dIn = distanceTo(full, 0, W, H)
      const d = at(dIn, CX + 32, CY)
      expectNear(at(m.values, CX + 32, CY), 1 - (d - 5) / 10, 1e-5, 'inward fade')
      expectEq(at(m.values, CX + 20, CY), 0, 'past the inward fade')
      expectEq(at(m.values, CX + 43, CY), 1, 'fringe')
      expectEq(at(m.values, CX + 46 + 20, CY), 1, 'ring')
      expectNear(at(m.values, CX + 46 + 35, CY), 0.5, 1e-5, 'outward fade')
      expectEq(at(m.values, CX + 46 + 41, CY), 0, 'past the outward fade')
    }),

    assert('Blend: strip and ring widen to 16 render pixels together', () => {
      const user = softDisc(40, 46)
      // longer 400: strip 2 + ring 12 = 14 < 16, widened by 16 / 14.
      const m = buildReplaceShapeMask(user, W, H, 'blend', 400, 1)
      const ring = 12 * (16 / 14)
      expectEq(at(m.values, CX + 46 + 13, CY), 1, 'ring reaches 13.7 px')
      expectNear(at(m.values, CX + 46 + 15, CY), 1 - (15 - ring) / 4, 1e-5, 'fade after the ring')
      expectEq(at(m.values, CX + 40 - 1, CY), 1, 'strip reaches 2.3 px')
    }),
  ]
}

function cropChecks(assert: ReturnType<typeof makeAssert>): Promise<void>[] {
  return [
    assert('a small blob on a large sprite: the crop lies inside it', () => {
      const source = maskSprite('crop-a', 1000, 800, blob(500, 400, 50))
      const crop = plan(source, 'replace')
      const m = crop.margins
      expectTrue(m.left < 0 && m.top < 0 && m.right < 0 && m.bottom < 0, 'negative margins')
      // box ≈ 100 + 2 × ~1 px reach, doubled by half its size per side.
      expectNear(crop.localWidth, 206, 4, 'crop width')
      expectNear(crop.localHeight, crop.localWidth, 1, 'square crop for a round blob')
      expectNear(-m.left + crop.localWidth / 2, 500, 1, 'centred on the blob')
      expectEq([crop.width, crop.height], [1024, 1024], 'render size by the size contract')
      expectEq(crop.localWidth, source.content.width + m.left + m.right, 'margins and size agree')
    }),

    assert('Blend reaches further than Replace on the same blob', () => {
      const source = maskSprite('crop-b', 1000, 800, blob(500, 400, 50))
      expectTrue(
        plan(source, 'blend').localWidth > plan(source, 'replace').localWidth,
        'ring and fade widen the crop',
      )
    }),

    assert('the aspect is clamped to 2:1 for a wide selection', () => {
      const source = maskSprite('crop-c', 1000, 400, (ctx) => ctx.fillRect(100, 190, 800, 20))
      const crop = plan(source, 'replace')
      const ratio = crop.localWidth / crop.localHeight
      expectTrue(ratio <= 2 && ratio >= 1.99, `ratio ${ratio}`)
      expectTrue(crop.margins.top > 0 && crop.margins.bottom > 0, 'taller than the sprite')
      expectTrue(crop.margins.left > 0 && crop.margins.right > 0, 'wider than the sprite')
    }),

    assert('the aspect is clamped to 1:2 for a tall selection', () => {
      const source = maskSprite('crop-d', 400, 1000, (ctx) => ctx.fillRect(190, 100, 20, 800))
      const crop = plan(source, 'replace')
      const ratio = crop.localWidth / crop.localHeight
      expectTrue(ratio >= 0.5 && ratio <= 0.51, `ratio ${ratio}`)
    }),

    assert('a fully set mask: Replace crops past the sprite, Blend has no edge', () => {
      const source = maskSprite('crop-e', 300, 200, (ctx) => ctx.fillRect(0, 0, 300, 200))
      const crop = plan(source, 'replace')
      const m = crop.margins
      expectTrue(m.left > 0 && m.top > 0 && m.right > 0 && m.bottom > 0, 'positive margins')
      const blend = planReplaceCrop(source, 'blend', null)
      expectEq(blend.ok ? 'ok' : blend.reason, 'no-edge', 'Blend refusal')
    }),

    assert('an empty mask is refused for both', () => {
      const source = maskSprite('crop-f', 300, 200, () => {})
      for (const kind of ['replace', 'blend'] as const) {
        const result = planReplaceCrop(source, kind, null)
        expectEq(result.ok ? 'ok' : result.reason, 'empty-mask', kind)
      }
    }),

    assert('the shape at render size and the reduced copy share the crop', () => {
      const source = maskSprite('crop-g', 1000, 800, blob(500, 400, 50))
      for (const kind of ['replace', 'blend'] as const) {
        const full = replaceShape(source, kind, null)
        const reduced = reducedReplaceShape(source, kind, null)
        if (!full.ok || !reduced.ok) throw new Error(`${kind}: refused`)
        const { crop, mask } = full.shape
        expectEq([mask.width, mask.height], [crop.width, crop.height], `${kind}: render size`)
        expectEq(reduced.shape.crop, crop, `${kind}: same crop`)
        expectTrue(Math.max(reduced.shape.mask.width, reduced.shape.mask.height) <= 256, 'reduced')
        // The blob centre, local (500, 400), in render pixels.
        const u = Math.round((500 + crop.margins.left) / full.shape.sx)
        const v = Math.round((400 + crop.margins.top) / full.shape.sy)
        const centre = mask.values[v * mask.width + u] ?? NaN
        expectEq(centre, kind === 'replace' ? 1 : 0, `${kind}: blob centre`)
        expectEq(mask.values[0], 0, `${kind}: crop corner kept`)
      }
    }),
  ]
}

/** Background colour by world quadrant around (qx, qy). */
function quadrantColour(x: number, y: number, qx: number, qy: number): [number, number, number] {
  return [x < qx ? 255 : 0, y < qy ? 255 : 0, 128]
}

function extractChecks(assert: ReturnType<typeof makeAssert>): Promise<void>[] {
  return [
    assert('the extract over a crop inside a rotated sprite shows the scene', () => {
      const source = maskSprite('extract-src', 1000, 800, blob(500, 400, 50), {
        x: 40,
        y: 30,
        scaleX: 1.5,
        scaleY: 1.5,
        rotation: 30,
      })
      const crop = plan(source, 'replace')
      const world = spriteWorldTransform(source)
      const centreLocal = {
        x: -crop.margins.left + crop.localWidth / 2,
        y: -crop.margins.top + crop.localHeight / 2,
      }
      const q = world.point(centreLocal)
      const bgOrigin = { x: -1500, y: -1500 }
      const bgSize = 4000
      const bgContent = createSurface(bgSize, bgSize)
      const qx = q.x - bgOrigin.x
      const qy = q.y - bgOrigin.y
      for (const [x0, y0, x1, y1] of [
        [0, 0, qx, qy],
        [qx, 0, bgSize, qy],
        [0, qy, qx, bgSize],
        [qx, qy, bgSize, bgSize],
      ] as const) {
        const [r, g, b] = quadrantColour(x0, y0, qx, qy)
        bgContent.ctx.fillStyle = `rgb(${r}, ${g}, ${b})`
        bgContent.ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
      }
      const bgMask = createSurface(bgSize, bgSize)
      bgMask.ctx.fillStyle = '#fff'
      bgMask.ctx.fillRect(0, 0, bgSize, bgSize)
      const bg: CanvasSprite = {
        ...maskSprite('extract-bg', 1, 1, () => {}),
        content: bgContent,
        mask: bgMask,
        composite: compositeThroughMask(bgContent, bgMask, createSurface(bgSize, bgSize)),
        transform: { x: bgOrigin.x, y: bgOrigin.y, scaleX: 1, scaleY: 1, rotation: 0 },
      }
      const doc: Document = {
        ...useDocumentStore().document.value,
        sprites: [bg, source],
        groups: [],
      }
      const extract = extractFlattenedClip(doc, source.id, crop.margins)
      expectEq([extract.width, extract.height], [crop.width, crop.height], 'extract size')
      const pixels = extract.ctx.getImageData(0, 0, extract.width, extract.height).data
      const sample = (lx: number, ly: number): number[] => {
        const u = Math.round(((lx + crop.margins.left) * crop.width) / crop.localWidth)
        const v = Math.round(((ly + crop.margins.top) * crop.height) / crop.localHeight)
        const i = (v * extract.width + u) * 4
        return [pixels[i] ?? -1, pixels[i + 1] ?? -1, pixels[i + 2] ?? -1]
      }
      for (const [dx, dy] of [
        [80, 80],
        [80, -80],
        [-80, 80],
        [-80, -80],
      ] as const) {
        const local = { x: centreLocal.x + dx, y: centreLocal.y + dy }
        const p = world.point(local)
        expectEq(
          sample(local.x, local.y),
          quadrantColour(p.x, p.y, q.x, q.y),
          `scene at ${dx},${dy}`,
        )
      }
      expectEq(sample(500, 400), [200, 40, 40], 'the source itself at the blob centre')
    }),
  ]
}

export async function runReplaceMaskSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  await Promise.all([
    ...builderChecks(assert),
    ...cropChecks(assert),
    ...sceneChecks(assert),
    ...extractChecks(assert),
  ])
  for (const result of results) {
    const message = `[replace-mask] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  return results
}
