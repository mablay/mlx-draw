// src/selfchecks/canvas-mask.spec.ts
//
// Mask-operation self-check: luminance→alpha conversion (the backend
// grayscale-PNG matte) and the stroke-composite primitive on a mask (reveal
// lerp / hide subtract with the stroke opacity as ceiling).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { maskFromLuminance } from '@/canvas/mask'
import { type RasterSurface, type SpriteId } from '@/types/canvas'
import { applyStrokeComposite } from '@/tools/brush-composite'
import type { BrushTarget } from '@/types/brush'
import type { CheckResult } from './sizes.spec'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): (name: string, fn: () => void) => void {
  return (name, fn) => {
    try {
      fn()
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

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function pixelAlpha(surface: RasterSurface, x: number, y: number): number {
  return surface.ctx.getImageData(x, y, 1, 1).data[3] ?? 0
}

export function runCanvasMaskSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  assert('maskFromLuminance: red channel becomes alpha, rgb forced white, crop honored', () => {
    // The backend's mask PNG decodes as grayscale luminance: alpha 255
    // everywhere, the matte value in the red channel.
    const source = createSurface(32, 32)
    const imageData = source.ctx.createImageData(32, 32)
    for (let i = 0; i < imageData.data.length; i += 4) {
      imageData.data[i] = 255
      imageData.data[i + 1] = 255
      imageData.data[i + 2] = 255
      imageData.data[i + 3] = 255
    }
    // A luminance ramp in the crop region [8, 8, 16, 16).
    for (let y = 8; y < 24; y++) {
      for (let x = 8; x < 24; x++) {
        const offset = (y * 32 + x) * 4
        const luminance = ((x - 8) / 15) * 255
        imageData.data[offset] = luminance
        imageData.data[offset + 1] = luminance
        imageData.data[offset + 2] = luminance
      }
    }
    source.ctx.putImageData(imageData, 0, 0)

    const converted = createSurface(16, 16)
    maskFromLuminance(converted, source.canvas, { x: 8, y: 8, width: 16, height: 16 })

    expectEq([converted.width, converted.height], [16, 16], 'conversion runs at the crop size')
    const corner = converted.ctx.getImageData(0, 0, 1, 1).data
    expectEq(corner[3], 0, 'luminance 0 → alpha 0')
    // rgb is forced white wherever alpha is nonzero (alpha-0 pixels read
    // back as rgb 0 — the canvas stores premultiplied color).
    const opposite = converted.ctx.getImageData(15, 15, 1, 1).data
    expectEq([opposite[0], opposite[1], opposite[2]], [255, 255, 255], 'rgb forced white')
    expectEq(opposite[3], 255, 'full luminance → alpha 255')
    // Luminance ramp: converted (k,k) ← source (8+k, 8+k) → (k/15)·255.
    const mid = converted.ctx.getImageData(11, 11, 1, 1).data
    expectEq(
      Math.abs((mid[3] ?? 0) - Math.round((11 / 15) * 255)) <= 1,
      true,
      `mid-luminance → mid alpha (a=${mid[3]}, r=${mid[0]})`,
    )
  })

  // -- mask brush commits ---------------------------------------------------------

  assert('mask reveal composite lerps mask alpha toward opaque, stroke opacity as ceiling', () => {
    const target = createSurface(8, 8)
    target.ctx.fillStyle = 'rgb(255, 255, 255)'
    target.ctx.fillRect(0, 0, 8, 8)
    target.ctx.globalCompositeOperation = 'destination-out'
    target.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
    target.ctx.fillRect(0, 0, 8, 8)
    target.ctx.globalCompositeOperation = 'source-over'
    target.markDirty()
    // Target mask now fully transparent (alpha 0).

    const scratch = createSurface(8, 8)
    scratch.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
    scratch.ctx.fillRect(0, 0, 8, 8)
    scratch.markDirty()

    const reveal: BrushTarget = {
      kind: 'sprite-alpha',
      spriteId: 'mask-spec-sprite' as SpriteId,
      mode: 'reveal',
    }
    applyStrokeComposite(target, reveal, scratch.canvas, 0.6)
    // source-over with alpha 0.6·255 = 153 onto 0 → 153.
    const revealed = pixelAlpha(target, 4, 4)
    expectEq(Math.abs(revealed - 153) <= 1, true, `reveal onto empty mask → ${revealed} ≈ 153`)

    // A second stroke lerps toward the ceiling without exceeding it.
    applyStrokeComposite(target, reveal, scratch.canvas, 0.6)
    const accumulated = pixelAlpha(target, 4, 4)
    const expected = Math.round(153 + 0.6 * 255 * (1 - 153 / 255))
    expectEq(
      Math.abs(accumulated - expected) <= 1,
      true,
      `second stroke lerps → ${accumulated} ≈ ${expected}`,
    )
    // State reset after commit.
    expectEq(target.ctx.globalAlpha, 1, 'globalAlpha reset')
    expectEq(target.ctx.globalCompositeOperation, 'source-over', 'composite op reset')
  })

  assert('mask hide composite subtracts alpha proportionally, stroke opacity as ceiling', () => {
    const target = createSurface(8, 8)
    target.ctx.fillStyle = 'rgb(255, 255, 255)'
    target.ctx.fillRect(0, 0, 8, 8)
    target.markDirty()
    // Target mask fully opaque.

    const scratch = createSurface(8, 8)
    scratch.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
    scratch.ctx.fillRect(0, 0, 8, 8)
    scratch.markDirty()

    const hide: BrushTarget = {
      kind: 'sprite-alpha',
      spriteId: 'mask-spec-sprite' as SpriteId,
      mode: 'erase',
    }
    applyStrokeComposite(target, hide, scratch.canvas, 0.5)
    // destination-out with alpha 0.5·255 → 255 × (1 − 0.5) = 127/128.
    const erased = pixelAlpha(target, 4, 4)
    expectEq(Math.abs(erased - Math.round(255 * 0.5)) <= 1, true, `erase half → ${erased} ≈ 128`)
    expectEq(target.ctx.globalAlpha, 1, 'globalAlpha reset')
    expectEq(target.ctx.globalCompositeOperation, 'source-over', 'composite op reset')
  })

  logResults('canvas-mask', results)
  return results
}
