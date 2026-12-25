// src/selfchecks/canvas-raster.spec.ts
//
// Raster-operations self-check: surface allocation, deep-clone
// independence, placeholder derivation, triplet construction (opaque mask,
// composite == content), and content-through-mask compositing with soft
// alpha — the write-funnel math the document store, project
// deserialization, and cut-out construction all share. Compositing is
// verified against an independent hand-executed canvas oracle (never the
// production primitive), for both the shared primitive and the project
// deserializer's fresh-composite build.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// These checks pin the current raster behavior of the focused canvas
// modules (split out of types/canvas.ts).

import {
  cloneRasterSurface,
  compositeThroughMask,
  createPlaceholderRaster,
  createRasterSurface,
} from '@/canvas/raster'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { type CanvasSpriteTriplet, type RasterSurface } from '@/types/canvas'
import { spriteFromSerialized } from '@/project/fromSerialized'
import type { SerializedCanvasSprite } from '@/types/canvas'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: throwMessage(error),
        expected: 'pass',
      })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}

/** Full-pixel-buffer comparison with a per-channel byte tolerance. */
function expectBytesWithin(
  actual: RasterSurface,
  expected: RasterSurface,
  tolerance: number,
  label: string,
): void {
  if (actual.width !== expected.width || actual.height !== expected.height) {
    throw new Error(
      `${label}: dimensions differ (${actual.width}×${actual.height} vs ${expected.width}×${expected.height})`,
    )
  }
  const da = actual.ctx.getImageData(0, 0, actual.width, actual.height).data
  const de = expected.ctx.getImageData(0, 0, expected.width, expected.height).data
  for (let i = 0; i < da.length; i++) {
    const delta = Math.abs((da[i] ?? 0) - (de[i] ?? 0))
    if (delta > tolerance) {
      throw new Error(
        `${label}: byte ${i} differs by ${delta} (actual ${da[i]}, expected ${de[i]}, tolerance ${tolerance})`,
      )
    }
  }
}

/** Dimension + full-pixel-buffer equality, byte for byte. */
function pixelsEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  expectBytesWithin(a, b, 0, label)
}

function maxAlpha(surface: RasterSurface): number {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  let max = 0
  for (let i = 3; i < data.length; i += 4) max = Math.max(max, data[i] ?? 0)
  return max
}

function expectMaskFullyOpaque(surface: RasterSurface, label: string): void {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      throw new Error(`${label}: mask alpha byte ${i} is ${data[i]}, expected 255`)
    }
  }
}

function expectFullyTransparent(surface: RasterSurface, label: string): void {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 0) {
      throw new Error(`${label}: alpha byte ${i + 3} is ${data[i + 3]}, expected 0`)
    }
  }
}

/** Painted sprite metadata for the deserialized-construction check. */
function serializedSprite(id: string, opacity: number, visible: boolean): SerializedCanvasSprite {
  return {
    id: id as SerializedCanvasSprite['id'],
    name: `sprite-${id}`,
    transform: { x: 10.5, y: -4.25, scaleX: 2, scaleY: 0.5, rotation: 45 },
    opacity,
    visible,
    provenance: {
      mode: 'redraw',
      prompt: 'p',
      model: 'm',
      seed: 7,
      seedMode: 'fixed',
      parentSpriteId: null,
    },
  }
}

export async function runCanvasRasterSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- surface allocation ---------------------------------------------------

  await assert(
    'createRasterSurface: declared dims, canvas backing, fresh surface transparent',
    () => {
      const surface = createRasterSurface(37, 23)
      expectEq(surface.width, 37, 'width')
      expectEq(surface.height, 23, 'height')
      expectEq(surface.canvas.width, 37, 'canvas width')
      expectEq(surface.canvas.height, 23, 'canvas height')
      expectEq(typeof surface.ctx.getImageData, 'function', 'ctx is a 2d context')
      expectEq(surface.ctx.canvas, surface.canvas, 'ctx backs the surface canvas')
      expectFullyTransparent(surface, 'fresh surface')
      surface.markDirty()
    },
  )

  // -- clone independence -----------------------------------------------------

  await assert('cloneRasterSurface: byte-equal copy, independent pixels', () => {
    const source = createRasterSurface(32, 16)
    source.ctx.fillStyle = 'rgba(200, 30, 90, 0.75)'
    source.ctx.fillRect(4, 2, 20, 10)
    source.markDirty()

    const clone = cloneRasterSurface(source)
    expectEq([clone.width, clone.height], [32, 16], 'clone dims')
    expectEq(clone.canvas !== source.canvas, true, 'clone canvas is a distinct canvas')
    expectEq(clone.ctx !== source.ctx, true, 'clone ctx is a distinct context')
    pixelsEqual(clone, source, 'clone pixels byte-equal')

    clone.ctx.fillStyle = 'rgb(0, 255, 0)'
    clone.ctx.fillRect(0, 0, 32, 16)
    clone.markDirty()
    expectEq(maxAlpha(source), 191, 'source alpha untouched by clone mutation (0.75 → 191)')
    pixelsEqual(source, cloneRasterSurface(source), 'source pixels unchanged')
  })

  // -- placeholder derivation ---------------------------------------------------

  await assert('createPlaceholderRaster: dims match, transparent in → transparent out', () => {
    const solid = createRasterSurface(64, 48)
    solid.ctx.fillStyle = 'rgb(220, 30, 30)'
    solid.ctx.fillRect(0, 0, 64, 48)
    solid.markDirty()

    const placeholder = createPlaceholderRaster(solid)
    expectEq([placeholder.width, placeholder.height], [64, 48], 'placeholder dims equal source')

    const transparent = createRasterSurface(64, 48)
    const blankPlaceholder = createPlaceholderRaster(transparent)
    expectFullyTransparent(blankPlaceholder, 'transparent input yields transparent placeholder')
  })

  await assert('createPlaceholderRaster: solid color desaturated and blurred', () => {
    const solid = createRasterSurface(64, 48)
    solid.ctx.fillStyle = 'rgb(220, 30, 30)'
    solid.ctx.fillRect(0, 0, 64, 48)
    solid.markDirty()

    const placeholder = createPlaceholderRaster(solid)
    // Interior of a solid region survives blur unchanged; grayscale(1) maps
    // the red to a neutral value, so rgb channels agree there.
    const pixel = placeholder.ctx.getImageData(32, 24, 1, 1).data
    expectEq(
      [pixel[0], pixel[1], pixel[2]],
      [pixel[0], pixel[0], pixel[0]],
      'interior is grayscale',
    )
    expectEq(pixel[3], 255, 'interior stays opaque')
    // The source red survives nowhere as red: placeholder differs from the
    // source in rgb while alpha is preserved.
    const sourcePixel = solid.ctx.getImageData(32, 24, 1, 1).data
    expectEq(
      Math.abs((pixel[0] ?? 0) - (sourcePixel[0] ?? 0)) > 1,
      true,
      'placeholder differs from the raw source (desaturated)',
    )
  })

  // -- triplet construction -------------------------------------------------------

  await assert(
    'createCanvasSpriteTriplet: shared dims, fully opaque mask, composite == content',
    () => {
      const triplet: CanvasSpriteTriplet = createCanvasSpriteTriplet(48, 32)
      expectEq(triplet.content.width, 48, 'content width')
      expectEq(triplet.content.height, 32, 'content height')
      expectEq([triplet.mask.width, triplet.mask.height], [48, 32], 'mask dims')
      expectEq([triplet.composite.width, triplet.composite.height], [48, 32], 'composite dims')
      expectMaskFullyOpaque(triplet.mask, 'fresh mask fully opaque')

      // Mask rgb is white (the natural choice documented on the triplet).
      const maskPixel = triplet.mask.ctx.getImageData(0, 0, 1, 1).data
      expectEq([maskPixel[0], maskPixel[1], maskPixel[2]], [255, 255, 255], 'mask rgb is white')

      triplet.content.ctx.fillStyle = 'rgba(10, 200, 30, 0.6)'
      triplet.content.ctx.fillRect(8, 4, 24, 16)
      triplet.content.markDirty()
      // The composite is only ever synced through the write funnel: after a
      // content edit, recompositing (content through the all-white mask) is a
      // plain content copy.
      compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
      const expected = createRasterSurface(48, 32)
      expected.ctx.drawImage(triplet.content.canvas, 0, 0)
      expectBytesWithin(
        triplet.composite,
        expected,
        1,
        'recomposited composite == content (mask all-white)',
      )
    },
  )

  await assert('createCanvasSpriteTriplet: empty content composites to an empty composite', () => {
    const triplet = createCanvasSpriteTriplet(16, 16)
    expectFullyTransparent(triplet.composite, 'empty content → empty composite')
  })

  // -- soft-alpha compositing (write-funnel math) -----------------------------------

  await assert('content-through-mask compositing: soft alpha multiplies (±1)', () => {
    const content = createRasterSurface(32, 32)
    content.ctx.fillStyle = 'rgba(200, 60, 20, 0.6)'
    content.ctx.fillRect(0, 0, 32, 32)
    content.markDirty()
    const mask = createRasterSurface(32, 32)
    mask.ctx.fillStyle = 'rgba(255, 255, 255, 0.5)'
    mask.ctx.fillRect(0, 0, 32, 32)
    mask.markDirty()

    const composite = createRasterSurface(32, 32)
    compositeThroughMask(content, mask, composite)

    const pixel = composite.ctx.getImageData(16, 16, 1, 1).data
    const contentAlpha = content.ctx.getImageData(16, 16, 1, 1).data[3] ?? 0
    const maskAlpha = mask.ctx.getImageData(16, 16, 1, 1).data[3] ?? 0
    const expectedAlpha = Math.round((contentAlpha * maskAlpha) / 255)
    expectEq(
      Math.abs((pixel[3] ?? 0) - expectedAlpha) <= 1,
      true,
      `composite alpha ${pixel[3]} ≈ content ${contentAlpha} × mask ${maskAlpha} (±1)`,
    )
    // The composite is otherwise empty — nothing drawn outside the overlap.
    expectEq(maxAlpha(composite), Math.max(pixel[3] ?? 0, 0), 'no stray painted pixels')
  })

  /**
   * Independent oracle for content-through-mask compositing: the documented
   * canvas sequence (content source-over, mask destination-in) executed with
   * raw canvas operations — never the production primitive, assembler, or
   * deserializer. Test-only.
   */
  function referenceComposite(content: RasterSurface, mask: RasterSurface): RasterSurface {
    const output = createRasterSurface(content.width, content.height)
    output.ctx.clearRect(0, 0, output.width, output.height)
    output.ctx.globalAlpha = 1
    output.ctx.globalCompositeOperation = 'source-over'
    output.ctx.drawImage(content.canvas, 0, 0)
    output.ctx.globalCompositeOperation = 'destination-in'
    output.ctx.drawImage(mask.canvas, 0, 0)
    output.ctx.globalCompositeOperation = 'source-over'
    output.ctx.globalAlpha = 1
    return output
  }

  await assert(
    'content-through-mask compositing: independent oracle matches production (±1)',
    () => {
      // Both production paths — the shared compositing primitive (rebuilt in
      // place, the write funnel's sequence) and the project deserializer's
      // fresh-composite build — must independently match a hand-executed
      // canvas oracle for the same content×mask pair.
      const content = createRasterSurface(24, 24)
      content.ctx.fillStyle = 'rgb(90, 200, 250)'
      content.ctx.fillRect(0, 0, 24, 24)
      content.ctx.fillStyle = 'rgba(255, 0, 0, 0.4)'
      content.ctx.fillRect(12, 0, 12, 24)
      content.markDirty()
      const mask = createRasterSurface(24, 24)
      mask.ctx.fillStyle = 'rgb(255, 255, 255)'
      mask.ctx.fillRect(0, 0, 24, 12)
      mask.ctx.fillStyle = 'rgba(255, 255, 255, 0.25)'
      mask.ctx.fillRect(0, 12, 24, 12)
      mask.markDirty()

      const expected = referenceComposite(content, mask)

      const viaFunnel = createRasterSurface(24, 24)
      compositeThroughMask(content, mask, viaFunnel)
      expectBytesWithin(
        viaFunnel,
        expected,
        1,
        'production composite == independent canvas oracle (±1)',
      )

      const sprite = spriteFromSerialized(serializedSprite('raster-deser', 0.8, true), {
        content,
        mask,
      })
      expectBytesWithin(
        sprite.composite,
        expected,
        1,
        'deserialized composite == independent canvas oracle (±1)',
      )
      expectEq(sprite.composite.width, 24, 'composite dims follow content')
    },
  )

  logResults('canvas-raster', results)
  return results
}
