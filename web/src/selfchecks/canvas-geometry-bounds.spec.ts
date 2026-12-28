// src/selfchecks/canvas-geometry-bounds.spec.ts
//
// Geometry/bounds self-check: Konva-backed sprite world matrices and
// corner projection (spriteWorldRect), cut-out crop round trips (local
// crop → world position), full-raster versus sampled-footprint bounds,
// composite-emptiness thresholds, and the missing-source failures the
// extract/scope operations must raise.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import Konva from 'konva'
import { identityTransform, spriteWorldRect } from '@/canvas/geometry'
import { isCompositeEmpty, selectedContentBounds, visibleContentBounds } from '@/canvas/bounds'
import {
  extractFlattenedClip,
  extractFlattenedClipNative,
  renderScopeComposite,
} from '@/canvas/render'
import {
  type CanvasSprite,
  type Document,
  type DocumentId,
  type RasterSurface,
  type SpriteId,
  type WorldBounds,
} from '@/types/canvas'
import { buildCutout } from '@/tools/cutout'
import type { CheckResult } from './sizes.spec'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectBoundsEq(actual: WorldBounds | null, expected: WorldBounds, label: string): void {
  if (!actual) throw new Error(`${label}: no bounds, expected ${JSON.stringify(expected)}`)
  // Exact up to floating-point noise: rotation goes through sin and cos.
  const settle = (v: number): number => Number(v.toFixed(9))
  const settled: WorldBounds = {
    x: settle(actual.x),
    y: settle(actual.y),
    width: settle(actual.width),
    height: settle(actual.height),
  }
  expectEq(settled, expected, label)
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

function makeSprite(
  id: string,
  width: number,
  height: number,
  transform: Partial<CanvasSprite['transform']>,
  paint?: (ctx: CanvasRenderingContext2D) => void,
): CanvasSprite {
  const triplet = createTriplet(width, height)
  if (paint) paint(triplet.composite.ctx)
  triplet.composite.markDirty()
  return {
    id: id as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: { ...identityTransform(), ...transform },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function createTriplet(
  width: number,
  height: number,
): {
  content: RasterSurface
  mask: RasterSurface
  composite: RasterSurface
} {
  const content = createSurface(width, height)
  const mask = createSurface(width, height)
  mask.ctx.fillStyle = 'rgb(255, 255, 255)'
  mask.ctx.fillRect(0, 0, width, height)
  const composite = createSurface(width, height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return { content, mask, composite }
}

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function makeDoc(sprites: CanvasSprite[]): Document {
  return {
    id: 'geo-spec-doc' as DocumentId,
    name: 'geometry selfcheck',
    sprites,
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

/** Alpha at or above this counts as painted (the shared footprint threshold). */
const FOOTPRINT_ALPHA_MIN = 10

export function runCanvasGeometryBoundsSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- world rect / corner projection ----------------------------------------

  assert('spriteWorldRect: identity transform is the raster rect', () => {
    const sprite = makeSprite('geo-id', 32, 16, {})
    expectBoundsEq(spriteWorldRect(sprite), { x: 0, y: 0, width: 32, height: 16 }, 'identity rect')
  })

  assert('spriteWorldRect: fractional translation + non-uniform scale stay exact', () => {
    const sprite = makeSprite('geo-frac', 32, 16, { x: 10.5, y: -4.25, scaleX: 2, scaleY: 0.5 })
    // Corners span x [10.5, 74.5], y [-4.25, 3.75].
    expectBoundsEq(
      spriteWorldRect(sprite),
      { x: 10.5, y: -4.25, width: 64, height: 8 },
      'fractional corners kept',
    )
  })

  assert('spriteWorldRect: rotation 90 projects all four corners', () => {
    const sprite = makeSprite('geo-rot', 20, 10, { rotation: 90 })
    // (u,v) → (-v, u): corners span x [-10, 0], y [0, 20].
    expectBoundsEq(
      spriteWorldRect(sprite),
      { x: -10, y: 0, width: 10, height: 20 },
      'rotated corner bounds',
    )
  })

  // -- cut-out crop round trip -------------------------------------------------

  assert('cutout: native crop, projected position, provenance, opacity', () => {
    const member = makeSprite(
      'geo-member',
      40,
      40,
      { x: 10, y: 20, scaleX: 2, scaleY: 3, rotation: 30 },
      (ctx) => {
        ctx.fillStyle = 'rgb(180, 30, 90)'
        ctx.fillRect(0, 0, 40, 40)
      },
    )
    const stencil = createSurface(40, 40)
    stencil.ctx.fillStyle = 'rgba(255, 255, 255, 0.8)'
    stencil.ctx.fillRect(8, 12, 16, 10)
    stencil.markDirty()

    const frame: WorldBounds = { x: 100, y: 200, width: 300, height: 300 }
    const cutout = buildCutout(member, member.composite, stencil, frame, member.opacity)
    expectEq(cutout === null, false, 'stencil is not empty')

    if (cutout) {
      expectEq(
        [cutout.content.width, cutout.content.height],
        [16, 10],
        'content is the native crop',
      )
      // Content pixels are the member's composite cropped, no resample.
      const contentData = cutout.content.ctx.getImageData(0, 0, 16, 10).data
      const memberData = member.composite.ctx.getImageData(8, 12, 16, 10).data
      expectEq([...contentData], [...memberData], 'content == member composite crop (byte-exact)')

      const maskData = cutout.mask.ctx.getImageData(0, 0, 16, 10).data
      const stencilData = stencil.ctx.getImageData(8, 12, 16, 10).data
      expectEq([...maskData], [...stencilData], 'mask == stencil crop (byte-exact)')

      expectEq(cutout.transform.scaleX, 2, 'scale carried from the member')
      expectEq(cutout.transform.scaleY, 3, 'scale carried from the member')
      expectEq(cutout.transform.rotation, 30, 'rotation carried from the member')

      // Position: the crop's top-left corner projected through the member's
      // world matrix — the same Konva-backed math the cutout builder runs.
      const group = new Konva.Group({
        x: member.transform.x,
        y: member.transform.y,
        scaleX: member.transform.scaleX,
        scaleY: member.transform.scaleY,
        rotation: member.transform.rotation,
      })
      const [a, b, c, d, e, f] = group.getAbsoluteTransform().getMatrix()
      group.destroy()
      expectEq(
        [cutout.transform.x, cutout.transform.y],
        [(a ?? 1) * 8 + (c ?? 0) * 12 + (e ?? 0), (b ?? 0) * 8 + (d ?? 1) * 12 + (f ?? 0)],
        'position == projected crop corner',
      )

      expectEq(cutout.opacity, member.opacity, 'member opacity reproduced')
      expectEq(cutout.status, { kind: 'idle' }, 'idle at creation')
      expectEq(
        cutout.provenance,
        { mode: 'entityMask', frame },
        'entityMask provenance names the frame rect',
      )
    }
  })

  assert('cutout: empty stencil yields null', () => {
    const member = makeSprite('geo-empty', 8, 8, {})
    const stencil = createSurface(8, 8)
    const cutout = buildCutout(
      member,
      member.composite,
      stencil,
      { x: 0, y: 0, width: 10, height: 10 },
      1,
    )
    expectEq(cutout, null, 'no cutout for an empty stencil')
  })

  // -- full-raster vs sampled-footprint bounds ----------------------------------

  assert('visibleContentBounds uses full raster rects (transparent margins included)', () => {
    const sprite = makeSprite('geo-margin', 100, 100, {}, (ctx) => {
      ctx.fillStyle = 'rgb(255, 0, 0)'
      ctx.fillRect(40, 40, 20, 20)
    })
    const doc = makeDoc([sprite])
    expectBoundsEq(
      visibleContentBounds(doc),
      { x: 0, y: 0, width: 100, height: 100 },
      'full raster rect',
    )
  })

  assert('selectedContentBounds uses the sampled visible footprint', () => {
    const sprite = makeSprite('geo-foot', 100, 100, {}, (ctx) => {
      ctx.fillStyle = 'rgb(255, 0, 0)'
      ctx.fillRect(40, 40, 20, 20)
    })
    const doc = makeDoc([sprite])
    // Footprint scan at scale 1: painted x/y ∈ [40, 59]; half-sample edge
    // expansion gives [39.5, 60.5].
    expectBoundsEq(
      selectedContentBounds(doc, new Set([sprite.id])),
      { x: 39.5, y: 39.5, width: 21, height: 21 },
      'footprint bounds with edge expansion',
    )
  })

  assert('selected bounds are rotation-aware through the world matrix', () => {
    const sprite = makeSprite('geo-footrot', 100, 100, { rotation: 90 }, (ctx) => {
      ctx.fillStyle = 'rgb(255, 0, 0)'
      ctx.fillRect(40, 40, 20, 20)
    })
    const doc = makeDoc([sprite])
    // Footprint [39.5, 60.5]² rotated 90°: (u,v) → (-v, u) → x [-60.5, -39.5].
    expectBoundsEq(
      selectedContentBounds(doc, new Set([sprite.id])),
      { x: -60.5, y: 39.5, width: 21, height: 21 },
      'rotated footprint bounds',
    )
  })

  assert('bounds skip hidden and transient sprites; unmatched selections yield null', () => {
    const hidden = makeSprite('geo-hidden', 32, 32, {})
    hidden.visible = false
    const pending = makeSprite('geo-pending', 32, 32, { x: 500, y: 500 })
    pending.status = { kind: 'pending', jobId: 'geo-spec-job' as never }
    const frame = makeSprite('geo-frame', 32, 32, { x: 500, y: 500 })
    frame.status = { kind: 'frame' }
    const visible = makeSprite('geo-visible', 32, 32, { x: 4, y: 8 })
    const doc = makeDoc([hidden, pending, frame, visible])
    expectBoundsEq(
      visibleContentBounds(doc),
      { x: 4, y: 8, width: 32, height: 32 },
      'only visible non-transient',
    )
    expectEq(selectedContentBounds(doc, new Set([hidden.id])), null, 'hidden selection → null')
    expectEq(selectedContentBounds(doc, new Set([pending.id])), null, 'pending selection → null')
  })

  // -- emptiness thresholds -------------------------------------------------------

  assert('isCompositeEmpty: threshold at alpha 10, sampled', () => {
    const empty = createSurface(16, 16)
    expectEq(isCompositeEmpty(empty), true, 'fully transparent composite is empty')

    const faint = createSurface(16, 16)
    const faintData = faint.ctx.createImageData(16, 16)
    for (let i = 3; i < faintData.data.length; i += 4) faintData.data[i] = FOOTPRINT_ALPHA_MIN - 1
    faint.ctx.putImageData(faintData, 0, 0)
    expectEq(isCompositeEmpty(faint), true, 'alpha 9 (below threshold) is empty')

    const painted = createSurface(16, 16)
    const paintedData = painted.ctx.createImageData(16, 16)
    for (let i = 3; i < paintedData.data.length; i += 4) paintedData.data[i] = FOOTPRINT_ALPHA_MIN
    painted.ctx.putImageData(paintedData, 0, 0)
    expectEq(isCompositeEmpty(painted), false, 'alpha 10 (at threshold) is painted')
  })

  // -- missing-source failures ------------------------------------------------------

  assert('extract/scope operations throw when the source sprite does not resolve', () => {
    const doc = makeDoc([makeSprite('geo-a', 16, 16, {})])
    const missing = 'geo-missing' as SpriteId
    expectThrowsSync(() => extractFlattenedClip(doc, missing), 'not found')
    expectThrowsSync(() => extractFlattenedClipNative(doc, missing), 'not found')
    expectThrowsSync(
      () => renderScopeComposite(doc, { x: 0, y: 0, width: 10, height: 10 }, missing),
      'not found',
    )
  })

  logResults('canvas-geometry-bounds', results)
  return results
}

function expectThrowsSync(fn: () => unknown, needle: string): void {
  try {
    fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return
  }
  throw new Error('expected a throw, but the call returned')
}
