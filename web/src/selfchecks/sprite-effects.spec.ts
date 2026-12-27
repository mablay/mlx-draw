// src/selfchecks/sprite-effects.spec.ts
//
// Self-check for the non-destructive sprite effects: the filter string and
// its fixed order, bake pixel samples through the shared scene renderer
// (exposure, contrast, saturation, hue, blur), blur radius following the sprite
// transform (sprite-local), neutral effects drawing byte-identically, the
// single-sprite export applying effects, the stage scene function drawing
// the same pixels as the bake, and the rasters never being written.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import Konva from 'konva'
import {
  effectsFilter,
  effectsSceneFunc,
  neutralEffects,
  transformPixelScale,
} from '@/canvas/effects'
import { createRasterSurface } from '@/canvas/raster'
import { flattenDocument, renderSpriteForExport } from '@/canvas/render'
import type {
  CanvasSprite,
  Document,
  DocumentId,
  RasterSurface,
  SpriteEffects,
  SpriteId,
} from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectNear(actual: number, expected: number, tolerance: number, label: string): void {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}: actual ${actual}, expected ${expected} ± ${tolerance}`)
  }
}

function makeAssert(results: CheckResult[]): (name: string, fn: () => void) => void {
  return (name, fn) => {
    try {
      fn()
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

function pixel(surface: RasterSurface, x: number, y: number): number[] {
  return [...surface.ctx.getImageData(x, y, 1, 1).data]
}

/** A sprite whose composite is `paint`ed directly (opaque mask semantics). */
function paintedSprite(
  id: string,
  width: number,
  height: number,
  paint: (ctx: CanvasRenderingContext2D) => void,
  effects: Partial<SpriteEffects> = {},
  transform: Partial<CanvasSprite['transform']> = {},
): CanvasSprite {
  const content = createRasterSurface(width, height)
  paint(content.ctx)
  const mask = createRasterSurface(width, height)
  mask.ctx.fillStyle = '#fff'
  mask.ctx.fillRect(0, 0, width, height)
  const composite = createRasterSurface(width, height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, ...transform },
    opacity: 1,
    effects: { ...neutralEffects(), ...effects },
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function solid(color: string): (ctx: CanvasRenderingContext2D) => void {
  return (ctx) => {
    ctx.fillStyle = color
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  }
}

function docOf(sprites: CanvasSprite[], width: number, height: number): Document {
  return {
    id: 'effects-spec-doc' as DocumentId,
    name: 'effects selfcheck',
    sprites,
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: width,
      canvasHeight: height,
    },
  }
}

/** Flatten one sprite alone on a canvas of its own size and sample (x, y). */
function bakeSample(sprite: CanvasSprite, x: number, y: number, width = 32, height = 32): number[] {
  return pixel(flattenDocument(docOf([sprite], width, height)), x, y)
}

export function runSpriteEffectsSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  assert('filter string: neutral is none, fixed order, blur scaled to output pixels', () => {
    expectEq(effectsFilter(neutralEffects()), 'none', 'neutral')
    expectEq(
      effectsFilter({ exposure: 1, contrast: 1.5, saturation: 0, hue: -45, blur: 3 }, 2),
      'brightness(2) contrast(1.5) saturate(0) hue-rotate(-45deg) blur(6px)',
      'all five, blur × pixel scale',
    )
    expectEq(transformPixelScale({ a: 2, b: 0, c: 0, d: 2 }), 2, 'uniform scale')
    expectEq(transformPixelScale({ a: 0, b: 3, c: -3, d: 0 }), 3, 'rotated scale')
  })

  assert('exposure +1 doubles a mid grey', () => {
    const sprite = paintedSprite('fx-exposure', 32, 32, solid('rgb(64, 64, 64)'), { exposure: 1 })
    const [r, g, b, a] = bakeSample(sprite, 16, 16)
    expectNear(r!, 128, 2, 'red')
    expectNear(g!, 128, 2, 'green')
    expectNear(b!, 128, 2, 'blue')
    expectEq(a, 255, 'alpha untouched')
  })

  assert('saturation 0 turns red grey; contrast 0 turns any colour mid grey', () => {
    const desaturated = paintedSprite('fx-sat', 32, 32, solid('rgb(255, 0, 0)'), { saturation: 0 })
    const [r, g, b] = bakeSample(desaturated, 16, 16)
    expectEq(r === g && g === b, true, `grey (got ${r},${g},${b})`)
    expectNear(r!, 54, 3, 'luminance-weighted red')

    const flat = paintedSprite('fx-contrast', 32, 32, solid('rgb(20, 200, 90)'), { contrast: 0 })
    const [cr, cg, cb] = bakeSample(flat, 16, 16)
    for (const [channel, value] of [
      ['red', cr],
      ['green', cg],
      ['blue', cb],
    ] as const) {
      expectNear(value!, 128, 2, `contrast 0 ${channel}`)
    }
  })

  assert('hue +120 turns red into an equally bright green and leaves grey alone', () => {
    const shifted = paintedSprite('fx-hue', 32, 32, solid('rgb(255, 0, 0)'), { hue: 120 })
    const [r, g, b, a] = bakeSample(shifted, 16, 16)
    expectNear(r!, 0, 2, 'red')
    expectNear(g!, 113, 3, 'green')
    expectNear(b!, 0, 2, 'blue')
    expectEq(a, 255, 'alpha untouched')

    const grey = paintedSprite('fx-hue-grey', 32, 32, solid('rgb(90, 90, 90)'), { hue: 120 })
    for (const value of bakeSample(grey, 16, 16).slice(0, 3)) expectNear(value, 90, 2, 'grey')
  })

  assert('blur leaks alpha past a hard edge and the radius follows the sprite scale', () => {
    // Opaque left half, transparent right half: the edge sits at x = 32.
    const halfOpaque = (ctx: CanvasRenderingContext2D): void => {
      ctx.fillStyle = 'rgb(0, 0, 255)'
      ctx.fillRect(0, 0, 32, 64)
    }
    const unblurred = paintedSprite('fx-blur-none', 64, 64, halfOpaque)
    expectEq(bakeSample(unblurred, 36, 32, 128, 64)[3], 0, 'no blur: hard edge')

    const blurred = paintedSprite('fx-blur', 64, 64, halfOpaque, { blur: 4 })
    const leak = bakeSample(blurred, 36, 32, 128, 64)[3]!
    if (!(leak > 0 && leak < 255)) throw new Error(`blur leak alpha ${leak} not in (0, 255)`)
    if (bakeSample(blurred, 28, 32, 128, 64)[3]! >= 255) {
      throw new Error('blur softens the inside of the edge')
    }

    // Twice the scale: the same leak sits twice as far out in world pixels.
    const scaled = paintedSprite(
      'fx-blur-scaled',
      64,
      64,
      halfOpaque,
      { blur: 4 },
      {
        scaleX: 2,
        scaleY: 2,
      },
    )
    const scaledLeak = bakeSample(scaled, 64 + 8, 64, 256, 128)[3]!
    expectNear(scaledLeak, leak, 6, 'leak at 2× distance under 2× scale')
  })

  assert('neutral effects draw byte-identically to a plain draw', () => {
    const sprite = paintedSprite('fx-neutral', 32, 32, (ctx) => {
      const gradient = ctx.createLinearGradient(0, 0, 32, 0)
      gradient.addColorStop(0, 'rgba(255, 0, 0, 0.2)')
      gradient.addColorStop(1, 'rgba(0, 80, 255, 1)')
      ctx.fillStyle = gradient
      ctx.fillRect(0, 0, 32, 32)
    })
    const baked = flattenDocument(docOf([sprite], 32, 32))
    const plain = createRasterSurface(32, 32)
    plain.ctx.drawImage(sprite.composite.canvas, 0, 0)
    const a = baked.ctx.getImageData(0, 0, 32, 32).data
    const b = plain.ctx.getImageData(0, 0, 32, 32).data
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) throw new Error(`byte ${i} differs (${a[i]} vs ${b[i]})`)
    }
  })

  assert('single-sprite export applies effects; rasters stay untouched', () => {
    const sprite = paintedSprite('fx-export', 32, 32, solid('rgb(64, 64, 64)'), { exposure: 1 })
    const exported = renderSpriteForExport(sprite)
    expectNear(pixel(exported, 16, 16)[0]!, 128, 2, 'exported red doubled')
    expectEq(pixel(sprite.content, 16, 16), [64, 64, 64, 255], 'content raster untouched')
    expectEq(pixel(sprite.composite, 16, 16), [64, 64, 64, 255], 'composite raster untouched')
  })

  assert('the stage scene function draws the same pixels as the bake', () => {
    const effects: SpriteEffects = {
      exposure: 0.5,
      contrast: 1.2,
      saturation: 0.4,
      hue: 60,
      blur: 2,
    }
    const sprite = paintedSprite(
      'fx-stage',
      48,
      48,
      (ctx) => {
        ctx.fillStyle = 'rgb(200, 60, 30)'
        ctx.fillRect(8, 8, 32, 32)
      },
      effects,
    )
    const baked = flattenDocument(docOf([sprite], 48, 48))

    const container = document.createElement('div')
    const stage = new Konva.Stage({ container, width: 48, height: 48 })
    try {
      const layer = new Konva.Layer()
      stage.add(layer)
      layer.add(
        new Konva.Image({
          image: sprite.composite.canvas,
          width: 48,
          height: 48,
          sceneFunc: effectsSceneFunc(effects),
        }),
      )
      const staged = layer.toCanvas({ pixelRatio: 1 })
      const ctx = staged.getContext('2d')
      if (!ctx) throw new Error('2D context unavailable')
      for (const [x, y] of [
        [24, 24],
        [9, 24],
        [42, 24],
      ] as const) {
        const stagePixel = [...ctx.getImageData(x, y, 1, 1).data]
        const bakePixel = pixel(baked, x, y)
        for (let channel = 0; channel < 4; channel++) {
          expectNear(stagePixel[channel]!, bakePixel[channel]!, 2, `(${x},${y}) channel ${channel}`)
        }
      }
    } finally {
      stage.destroy()
    }
  })

  assert('a fitted-size draw blurs like the same sprite under a scaled transform', () => {
    const effects: SpriteEffects = { ...neutralEffects(), blur: 6 }
    const sprite = paintedSprite(
      'fx-thumb',
      48,
      48,
      (ctx) => {
        ctx.fillStyle = 'rgb(240, 240, 240)'
        ctx.fillRect(16, 16, 16, 16)
      },
      effects,
    )
    const render = (image: Konva.ImageConfig): HTMLCanvasElement => {
      const container = document.createElement('div')
      const stage = new Konva.Stage({ container, width: 24, height: 24 })
      try {
        const layer = new Konva.Layer()
        stage.add(layer)
        layer.add(new Konva.Image(image))
        return layer.toCanvas({ pixelRatio: 1 })
      } finally {
        stage.destroy()
      }
    }
    const fitted = render({
      image: sprite.composite.canvas,
      width: 24,
      height: 24,
      sceneFunc: effectsSceneFunc(effects, 0.5),
    })
    const scaled = render({
      image: sprite.composite.canvas,
      width: 48,
      height: 48,
      scaleX: 0.5,
      scaleY: 0.5,
      sceneFunc: effectsSceneFunc(effects),
    })
    const read = (canvas: HTMLCanvasElement, x: number, y: number): number[] => {
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2D context unavailable')
      return [...ctx.getImageData(x, y, 1, 1).data]
    }
    for (const [x, y] of [
      [12, 12],
      [8, 12],
      [5, 12],
      [3, 3],
    ] as const) {
      const a = read(fitted, x, y)
      const b = read(scaled, x, y)
      for (let channel = 0; channel < 4; channel++) {
        expectNear(a[channel]!, b[channel]!, 3, `(${x},${y}) channel ${channel}`)
      }
    }
  })

  logResults('sprite-effects', results)
  return results
}
