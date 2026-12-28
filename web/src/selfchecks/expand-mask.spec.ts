// src/selfchecks/expand-mask.spec.ts
//
// Self-check fixtures for Expand's hole, change mask and fill: the hole
// covers whole 8 x 8 blocks, the 4 px fade sits only at the hole's inner
// edge (the render's outer border is not outside), every hole value is
// above 0 and every other value 0, a fully covered render is refused; the
// reduced build keeps the block grid in render pixels; the strip follows
// only the picture's straight edges; the fill leaves no
// transparent pixel, keeps opaque pixels exactly, continues the side strips
// into the corners and fills a cut-out from its surroundings; and a rotated,
// scaled sprite through the sized extract: the scene in the right place,
// another sprite in the new area kept, the sent extract opaque.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { neutralEffects } from '@/canvas/effects'
import { planExpand, type ExpandPlan } from '@/canvas/expandPlan'
import {
  buildExpandMask,
  expandExtract,
  expandHoleRefusalMessage,
  reducedExpandMask,
  rowMeanFill,
  withExpandStrip,
  type ExpandHoleRefusal,
} from '@/canvas/expandMask'
import type { ChangeMask } from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { useDocumentStore } from '@/composables/useDocumentStore'
import type { CanvasSprite, Document, RasterSurface, SpriteId, Transform } from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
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

function expectRgb(actual: number[], expected: number[], tol: number, label: string): void {
  for (let c = 0; c < 3; c++) {
    expectNear(actual[c] ?? NaN, expected[c] ?? NaN, tol, `${label} channel ${c}`)
  }
}

/** RGBA pixels of `width`×`height`, opaque grey where `opaque(x, y)`, transparent elsewhere. */
function alphaImage(
  width: number,
  height: number,
  opaque: (x: number, y: number) => boolean,
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      data[i] = data[i + 1] = data[i + 2] = 128
      data[i + 3] = opaque(x, y) ? 255 : 0
    }
  }
  return data
}

function maskOf(data: Uint8ClampedArray, width: number, height: number): ChangeMask {
  const result = buildExpandMask(data, width, height)
  if (!result.ok) throw new Error(`refused: ${result.reason}`)
  return result.mask
}

function valueAt(mask: ChangeMask, x: number, y: number): number {
  return mask.values[y * mask.width + x] ?? NaN
}

/** Every 8 x 8 block either entirely above 0 or entirely 0. */
function wholeBlocks(mask: ChangeMask): boolean {
  for (let by = 0; by < mask.height; by += 8) {
    for (let bx = 0; bx < mask.width; bx += 8) {
      let set = 0
      let total = 0
      for (let y = by; y < Math.min(mask.height, by + 8); y++) {
        for (let x = bx; x < Math.min(mask.width, bx + 8); x++) {
          total++
          if (valueAt(mask, x, y) > 0) set++
        }
      }
      if (set !== 0 && set !== total) return false
    }
  }
  return true
}

function maskChecks(assert: Assert): Promise<void>[] {
  return [
    assert('the hole covers whole 8 x 8 blocks, at most 7 px into the picture', () => {
      // Picture up to x = 37: the hole starts at 37, its block at 32.
      const mask = maskOf(
        alphaImage(128, 64, (x) => x < 37),
        128,
        64,
      )
      expectTrue(wholeBlocks(mask), 'whole blocks')
      expectEq(valueAt(mask, 31, 10), 0, 'picture before the block')
      expectTrue(valueAt(mask, 32, 10) > 0, 'the block reaches into the picture')
      // An irregular hole: a transparent disc inside the picture.
      const disc = maskOf(
        alphaImage(96, 96, (x, y) => Math.hypot(x - 45.3, y - 50.7) > 13),
        96,
        96,
      )
      expectTrue(wholeBlocks(disc), 'whole blocks around a disc')
    }),

    assert('the 4 px fade sits only at the inner edge', () => {
      const mask = maskOf(
        alphaImage(128, 64, (x) => x < 32),
        128,
        64,
      )
      for (const [x, expected] of [
        [32, 0.25],
        [33, 0.5],
        [34, 0.75],
        [35, 1],
        [80, 1],
      ] as const) {
        expectNear(valueAt(mask, x, 30), expected, 1e-6, `value at x = ${x}`)
      }
      // The render's outer border is not outside the hole: no fade there.
      expectEq(valueAt(mask, 127, 30), 1, 'right border')
      expectEq(valueAt(mask, 90, 0), 1, 'top border')
      expectEq(valueAt(mask, 90, 63), 1, 'bottom border')
      expectEq(mask.max, 1, 'max')
    }),

    assert('every hole value is above 0, 0 everywhere else', () => {
      // A soft fringe pixel (alpha 0.99) counts as hole.
      const data = alphaImage(64, 64, () => true)
      data[(20 * 64 + 20) * 4 + 3] = 252
      const mask = maskOf(data, 64, 64)
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const inBlock = x >= 16 && x < 24 && y >= 16 && y < 24
          const v = valueAt(mask, x, y)
          if (inBlock) expectTrue(v >= 1 / 255 - 1e-9, `hole value at ${x},${y}: ${v}`)
          else expectEq(v, 0, `outside value at ${x},${y}`)
        }
      }
      expectEq(valueAt(mask, 16, 20), 0.25, 'the block edge is a pixel from the picture')
      expectEq(valueAt(mask, 20, 20), 1, 'the block centre is 4 px from the picture')
    }),

    assert('a render the picture covers is refused as no-hole', () => {
      const result = buildExpandMask(
        alphaImage(64, 64, () => true),
        64,
        64,
      )
      expectEq(result.ok ? 'ok' : result.reason, 'no-hole', 'refusal')
      const reason: ExpandHoleRefusal = 'no-hole'
      expectEq(
        expandHoleRefusalMessage(reason),
        'The new frame is already covered by the picture',
        'message',
      )
    }),

    assert('a reduced build keeps the block grid and the fade in render pixels', () => {
      // A 64 x 32 build of a 256 x 128 render: a block is 2 build pixels.
      const result = buildExpandMask(
        alphaImage(64, 32, (x) => x < 41),
        64,
        32,
        { x: 4, y: 4 },
      )
      if (!result.ok) throw new Error('refused')
      const { mask } = result
      // The hole starts at render x 164, its block at render x 160 (build x 40).
      expectEq(valueAt(mask, 39, 5), 0, 'picture before the block')
      expectNear(valueAt(mask, 40, 5), 1, 1e-6, 'one build pixel is 4 render px: full value')
      expectTrue(valueAt(mask, 41, 5) === 1, 'inside the hole')
    }),
  ]
}

/** The strip of an Expand of `width`×`height` render pixels around `source`. */
function stripOf(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  source: { x0: number; y0: number; x1: number; y1: number },
): (x: number, y: number) => number {
  const mask = withExpandStrip(maskOf(data, width, height), source)
  return (x, y) => mask.strip?.[y * width + x] ?? 0
}

function stripChecks(assert: Assert): Promise<void>[] {
  return [
    assert('the strip falls evenly over 64 px of picture beside the new area', () => {
      const strip = stripOf(
        alphaImage(768, 512, (x) => x < 512),
        768,
        512,
        { x0: 0, y0: 0, x1: 512, y1: 512 },
      )
      expectEq(strip(512, 200), 1, 'the new area at the edge, so its fade never shows')
      expectEq(strip(515, 200), 1, 'the whole 4 px fade')
      expectEq(strip(600, 200), 0, 'nothing farther out')
      expectNear(strip(511, 200), 63.5 / 64, 1e-6, 'beside the edge')
      expectNear(strip(480, 200), 0.5078, 1e-3, 'half way')
      expectTrue(strip(448, 200) > 0, 'the 64th pixel')
      expectEq(strip(447, 200), 0, 'past the strip')
      expectEq(strip(511, 0), strip(511, 200), 'the unextended sides have no strip')
    }),

    assert('an edge between two blocks starts the strip at the hole', () => {
      const strip = stripOf(
        alphaImage(768, 512, (x) => x >= 260),
        768,
        512,
        { x0: 259.6, y0: 0, x1: 768, y1: 512 },
      )
      expectEq(strip(263, 200), 1, 'the hole covers the block')
      expectNear(strip(264, 200), 63.5 / 64, 1e-6, 'beside the hole')
    }),

    assert('the strip runs around a corner of the picture', () => {
      const strip = stripOf(
        alphaImage(768, 768, (x, y) => x < 512 && y < 512),
        768,
        768,
        { x0: 0, y0: 0, x1: 512, y1: 512 },
      )
      expectNear(strip(100, 511), 63.5 / 64, 1e-6, 'bottom edge')
      expectNear(strip(511, 100), 63.5 / 64, 1e-6, 'right edge')
      expectTrue(strip(460, 460) > 0 && strip(440, 440) === 0, 'the corner')
    }),

    assert('a cut-out gets the strip at the straight edge only, not around its outline', () => {
      // A figure x 200 to 400 that reaches the picture's bottom edge at y = 512.
      const strip = stripOf(
        alphaImage(768, 768, (x, y) => x >= 200 && x < 400 && y >= 80 && y < 512),
        768,
        768,
        { x0: 0, y0: 0, x1: 640, y1: 512 },
      )
      expectTrue(strip(300, 511) > 0.9, 'where the figure meets the edge')
      expectEq(strip(201, 300), 0, 'its side')
      expectEq(strip(300, 81), 0, 'its top')
      expectEq(strip(500, 500), 0, 'the transparent surroundings')
    }),

    assert('a soft last row of the picture leaves no gap before the strip', () => {
      // The hole takes the picture's last block, inside its rect.
      const data = alphaImage(768, 768, (_x, y) => y < 511)
      const mask = withExpandStrip(maskOf(data, 768, 768), { x0: 0, y0: 0, x1: 768, y1: 512 })
      const weight = (y: number) =>
        Math.max(
          mask.values[y * 768 + 300] ?? 0,
          Math.min(1, 2 * (mask.strip?.[y * 768 + 300] ?? 0)),
        )
      expectTrue((mask.values[504 * 768 + 300] ?? 0) < 1, 'the hole fades here')
      for (let y = 490; y < 530; y++) expectEq(weight(y), 1, `row ${y}`)
    }),

    assert('a small picture gets a narrower strip, other sprites none', () => {
      const other = (x: number, y: number) => x >= 700 && y < 200
      const strip = stripOf(
        alphaImage(1024, 768, (x, y) => (x < 352 && y < 240) || other(x, y)),
        1024,
        768,
        { x0: 0, y0: 0, x1: 352, y1: 240 },
      )
      expectTrue(strip(320, 100) > 0, 'the 32nd pixel')
      expectEq(strip(319, 100), 0, 'past 32 px')
      expectEq(strip(700, 100), 0, 'a sprite in the new area')
    }),
  ]
}

function createSurface(width: number, height: number): RasterSurface {
  return createRasterSurface(width, height)
}

function pixel(surface: RasterSurface, x: number, y: number): number[] {
  return Array.from(surface.ctx.getImageData(x, y, 1, 1).data)
}

function everyOpaque(surface: RasterSurface): boolean {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
  return true
}

const A = [200, 40, 40]
const B = [40, 160, 60]

function fillChecks(assert: Assert): Promise<void>[] {
  /** 128 x 96, the source's rect [32, 96) x [16, 80): rows above y = 48 colour A, below colour B. */
  const extract = (): RasterSurface => {
    const s = createSurface(128, 96)
    s.ctx.fillStyle = `rgb(${A.join(',')})`
    s.ctx.fillRect(32, 16, 64, 32)
    s.ctx.fillStyle = `rgb(${B.join(',')})`
    s.ctx.fillRect(32, 48, 64, 32)
    // A cut-out: a transparent square inside the A rows.
    s.ctx.clearRect(56, 24, 6, 6)
    return s
  }
  const rect = { x0: 32, y0: 16, x1: 96, y1: 80 }

  return [
    assert('the sent extract has no transparent pixel, opaque pixels kept', () => {
      const filled = rowMeanFill(extract(), rect)
      expectTrue(everyOpaque(filled), 'every pixel opaque')
      expectEq(pixel(filled, 40, 20).slice(0, 3), A, 'source pixel unchanged (A)')
      expectEq(pixel(filled, 90, 75).slice(0, 3), B, 'source pixel unchanged (B)')
    }),

    assert('side strips carry each row, corners continue the side strips', () => {
      const filled = rowMeanFill(extract(), rect)
      expectRgb(pixel(filled, 4, 24), A, 3, 'left strip, A rows')
      expectRgb(pixel(filled, 4, 72), B, 3, 'left strip, B rows')
      expectRgb(pixel(filled, 124, 24), A, 3, 'right strip, A rows')
      expectRgb(pixel(filled, 124, 72), B, 3, 'right strip, B rows')
      expectRgb(pixel(filled, 2, 2), A, 3, 'top-left corner')
      expectRgb(pixel(filled, 125, 2), A, 3, 'top-right corner')
      expectRgb(pixel(filled, 2, 93), B, 3, 'bottom-left corner')
      expectRgb(pixel(filled, 125, 93), B, 3, 'bottom-right corner')
      expectRgb(pixel(filled, 88, 2), A, 3, 'above the source')
      expectRgb(pixel(filled, 88, 93), B, 3, 'below the source')
    }),

    assert('a cut-out inside the source is filled from its surroundings', () => {
      const filled = rowMeanFill(extract(), rect)
      expectRgb(pixel(filled, 58, 26), A, 4, 'cut-out centre')
    }),

    assert('no known pixel: a neutral fill, still opaque', () => {
      const filled = rowMeanFill(createSurface(64, 64), { x0: 16, y0: 16, x1: 48, y1: 48 })
      expectTrue(everyOpaque(filled), 'opaque')
      expectRgb(pixel(filled, 30, 30), [128, 128, 128], 1, 'grey')
    }),
  ]
}

function solidSprite(
  id: string,
  w: number,
  h: number,
  rgb: number[],
  transform: Transform,
): CanvasSprite {
  const content = createSurface(w, h)
  content.ctx.fillStyle = `rgb(${rgb.join(',')})`
  content.ctx.fillRect(0, 0, w, h)
  const mask = createSurface(w, h)
  mask.ctx.fillStyle = '#fff'
  mask.ctx.fillRect(0, 0, w, h)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite: compositeThroughMask(content, mask, createSurface(w, h)),
    transform,
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function docOf(sprites: CanvasSprite[]): Document {
  return { ...useDocumentStore().document.value, sprites, groups: [] }
}

function planOf(width: number, height: number, right: number): ExpandPlan {
  const result = planExpand(width, height, { right })
  if (!result.ok) throw new Error(`plan refused: ${result.reason}`)
  return result.plan
}

const RED = [200, 40, 40]
const BLUE = [30, 60, 200]

function extractChecks(assert: Assert): Promise<void>[] {
  const transform: Transform = { x: 300, y: 200, scaleX: 1.5, scaleY: 1.5, rotation: 30 }
  return [
    assert('a rotated sprite through the extract: scene placed, new area hole, sent opaque', () => {
      const source = solidSprite('expand-src', 200, 100, RED, transform)
      const plan = planOf(200, 100, 100)
      // Another sprite reaching into the new area, centred on local (270, 50).
      const world = spriteWorldTransform(source)
      const centre = world.point({ x: 270, y: 50 })
      const other = solidSprite('expand-other', 40, 40, BLUE, {
        x: centre.x - 20,
        y: centre.y - 20,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
      })
      const doc = docOf([source, other])
      const result = expandExtract(doc, source.id, plan)
      if (!result.ok) throw new Error(`refused: ${result.reason}`)
      const { flattened, filled, mask } = result.extract
      expectEq([flattened.width, flattened.height], [plan.render.width, plan.render.height], 'size')
      expectEq([mask.width, mask.height], [plan.render.width, plan.render.height], 'mask size')
      const m = plan.renderMargins
      const kx = plan.render.width / (200 + m.left + m.right)
      const ky = plan.render.height / (100 + m.top + m.bottom)
      const at = (lx: number, ly: number) => ({
        x: Math.floor((lx + m.left) * kx),
        y: Math.floor((ly + m.top) * ky),
      })
      const inSource = at(100, 50)
      expectEq(pixel(flattened, inSource.x, inSource.y), [...RED, 255], 'the source, upright')
      expectEq(valueAt(mask, inSource.x, inSource.y), 0, 'the source is not hole')
      const inOther = at(270, 50)
      expectEq(pixel(flattened, inOther.x, inOther.y), [...BLUE, 255], 'the other sprite')
      expectEq(valueAt(mask, inOther.x, inOther.y), 0, 'the other sprite is kept')
      const inNew = at(250, 10)
      expectEq(pixel(flattened, inNew.x, inNew.y)[3], 0, 'the new area is empty')
      expectEq(valueAt(mask, inNew.x, inNew.y), 1, 'the new area is hole')
      expectTrue(everyOpaque(filled), 'the sent extract is opaque')
      expectRgb(pixel(filled, inNew.x, inNew.y), RED, 3, 'the fill continues the source')
    }),

    assert(
      'a cropped frame: only the picture inside it is sent, the hole only past the edge',
      () => {
        const source = solidSprite('expand-src-c', 300, 200, RED, transform)
        const planned = planExpand(300, 200, { left: -170, top: -20, right: 90 })
        if (!planned.ok) throw new Error(`plan refused: ${planned.reason}`)
        const { plan } = planned
        const result = expandExtract(docOf([source]), source.id, plan)
        if (!result.ok) throw new Error(`refused: ${result.reason}`)
        const { filled, mask } = result.extract
        const m = plan.renderMargins
        const edge = Math.floor(((300 + m.left) * plan.render.width) / (300 + m.left + m.right))
        let wrong = 0
        for (let y = 0; y < mask.height; y++) {
          for (let x = 0; x < mask.width; x++) {
            const hole = valueAt(mask, x, y) > 0
            if (x < edge - 8 ? hole : x > edge && !hole) wrong++
          }
        }
        expectEq(wrong, 0, 'hole pixels out of place')
        expectTrue(everyOpaque(filled), 'the sent extract is opaque')
        expectRgb(pixel(filled, 0, 0), RED, 1, 'the cropped corner is picture')
        expectRgb(pixel(filled, mask.width - 1, 5), RED, 3, 'the fill continues the picture')
      },
    ),

    assert('the reduced build matches the hole and refuses a covered frame', () => {
      const source = solidSprite('expand-src-r', 200, 100, RED, transform)
      const plan = planOf(200, 100, 100)
      const reduced = reducedExpandMask(docOf([source]), source.id, plan)
      if (!reduced.ok) throw new Error(`refused: ${reduced.reason}`)
      const { mask, scale } = reduced
      expectTrue(Math.max(mask.width, mask.height) <= 256, 'long side at most 256')
      expectNear(scale.x, plan.render.width / mask.width, 1e-9, 'scale')
      const m = plan.renderMargins
      const u = Math.floor(((250 + m.left) * plan.render.width) / (300 + m.left) / scale.x)
      const v = Math.floor(((50 + m.top) * plan.render.height) / (100 + m.top + m.bottom) / scale.y)
      expectTrue(valueAt(mask, u, v) > 0, 'the new area is hole')
      const w = Math.floor(((100 + m.left) * plan.render.width) / (300 + m.left) / scale.x)
      expectEq(valueAt(mask, w, v), 0, 'the source is not')
      // An opaque backdrop under everything covers the whole frame.
      const backdrop = solidSprite('expand-backdrop', 4000, 4000, BLUE, {
        x: -1500,
        y: -1500,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
      })
      const covered = docOf([backdrop, source])
      const full = expandExtract(covered, source.id, plan)
      expectEq(full.ok ? 'ok' : full.reason, 'no-hole', 'render size refuses')
      const small = reducedExpandMask(covered, source.id, plan)
      expectEq(small.ok ? 'ok' : small.reason, 'no-hole', 'reduced build refuses')
    }),
  ]
}

type Assert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function makeAssert(results: CheckResult[]): Assert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

export async function runExpandMaskSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  await Promise.all([
    ...maskChecks(assert),
    ...stripChecks(assert),
    ...fillChecks(assert),
    ...extractChecks(assert),
  ])
  for (const result of results) {
    const message = `[expand-mask] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  return results
}
