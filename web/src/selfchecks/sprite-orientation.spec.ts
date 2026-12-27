// src/selfchecks/sprite-orientation.spec.ts
//
// Self-check for sprite orientation (@doc docs/frontend/canvas-operations.md#geometry-and-spaces).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Commits transforms on a sprite whose every pixel is distinct and asserts:
//  - every pixel keeps its place on the canvas, for tilts all around with and
//    without mirrors,
//  - the sprite's own top edge ends up within 45° of the canvas's top,
//  - undo and redo restore rasters byte-exactly, transform and Expand frame,
//  - the live node follows even when the stored rotation did not change,
//  - text boxes and pending sprites keep their rasters.

import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { compositeThroughMask } from '@/canvas/raster'
import { identityTransform, spriteWorldTransform } from '@/canvas/geometry'
import { neutralEffects } from '@/canvas/effects'
import { dispatchAction } from '@/application/actions'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useSessionState } from '@/composables/useSessionState'
import { useStageBridge } from '@/composables/useStageBridge'
import type { CanvasSprite, JobId, RasterSurface, SpriteId, Transform } from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

const W = 12
const H = 8

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function bytes(surface: RasterSurface): number[] {
  return Array.from(surface.ctx.getImageData(0, 0, surface.width, surface.height).data)
}

let counter = 0

/** Red tells the column, green the row; the mask alpha differs per pixel. */
function markedSprite(patch: Partial<CanvasSprite> = {}): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(W, H)
  const content = triplet.content.ctx.createImageData(W, H)
  const mask = triplet.mask.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = (y * W + x) * 4
      content.data.set([x * 20, y * 30, 90, 255], at)
      mask.data.set([255, 255, 255, 100 + y * W + x], at)
    }
  }
  triplet.content.ctx.putImageData(content, 0, 0)
  triplet.mask.ctx.putImageData(mask, 0, 0)
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return {
    id: `orientation-spec-${++counter}` as SpriteId,
    name: 'marked',
    ...triplet,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
    ...patch,
  }
}

/** Where every source pixel, named by its colour, lies on the canvas. */
function pixelPlaces(sprite: CanvasSprite): Map<string, { x: number; y: number }> {
  const world = spriteWorldTransform(sprite)
  const { width, height } = sprite.content
  const data = bytes(sprite.content)
  const alpha = bytes(sprite.mask)
  const places = new Map<string, { x: number; y: number }>()
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4
      const key = `${data[at]},${data[at + 1]},${alpha[at + 3]}`
      places.set(key, world.point({ x: x + 0.5, y: y + 0.5 }))
    }
  }
  return places
}

export async function runSpriteOrientationSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const live = (id: SpriteId): CanvasSprite => doc.sprites.value.find((o) => o.id === id)!

  async function assert(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: error instanceof Error ? error.message : String(error),
        expected: 'pass',
      })
    }
  }

  async function transform(id: SpriteId, after: Partial<Transform>): Promise<void> {
    const before = { ...live(id).transform }
    const result = await dispatchAction({
      type: 'sprite-transform',
      updates: [{ spriteId: id, before, after: { ...before, ...after } }],
    })
    expectEq(result.status, 'applied', 'transform applied')
  }

  await assert('the picture stays in place and the top edge ends up topmost', async () => {
    for (const [scaleX, scaleY] of [
      [2, 3],
      [-2, 3],
      [2, -3],
      [-2, -3],
    ] as const) {
      for (let rotation = -180; rotation <= 360; rotation += 15) {
        const label = `rotation ${rotation}, scale ${scaleX}/${scaleY}`
        const after = { x: 40, y: -25, scaleX, scaleY, rotation }
        const sprite = markedSprite()
        const expected = pixelPlaces({ ...sprite, transform: after })
        doc.addSprite(sprite)
        await transform(sprite.id, after)
        const turned = live(sprite.id)
        const places = pixelPlaces(turned)
        expectEq(places.size, W * H, `${label}: every pixel is still there`)
        for (const [key, at] of expected) {
          const now = places.get(key)
          const off = now ? Math.hypot(now.x - at.x, now.y - at.y) : Infinity
          if (off > 1e-3) throw new Error(`${label}: pixel ${key} moved by ${off}`)
        }
        const world = spriteWorldTransform(turned)
        const [from, to] = [world.point({ x: 0, y: 1 }), world.point({ x: 0, y: 0 })]
        const tilt = (Math.atan2(to.x - from.x, from.y - to.y) * 180) / Math.PI
        expectEq(Math.abs(tilt) <= 45.001, true, `${label}: top edge tilted by ${tilt}`)
        expectEq(turned.transform.scaleY > 0, true, `${label}: positive vertical scale`)
        expectEq(
          [turned.mask.width, turned.composite.width, turned.composite.height],
          [turned.content.width, turned.content.width, turned.content.height],
          `${label}: rasters share one size`,
        )
        doc.removeSprite(sprite.id)
      }
    }
  })

  await assert('a tilt of exactly 45° keeps the rasters', async () => {
    for (const rotation of [45, -45]) {
      const sprite = markedSprite()
      doc.addSprite(sprite)
      await transform(sprite.id, { rotation })
      expectEq(live(sprite.id).content.width, W, `${rotation}°: not turned`)
      expectEq(live(sprite.id).transform.rotation, rotation, `${rotation}°: rotation kept`)
      doc.removeSprite(sprite.id)
    }
  })

  await assert('undo and redo turn rasters, transform and Expand frame together', async () => {
    const sprite = markedSprite()
    doc.addSprite(sprite)
    session.replaceSelection([sprite.id])
    const frame = useExpandFrame()
    frame.setExtension(sprite.id, { left: 1, top: 2, right: 3, bottom: 4 })
    const state = (): unknown => {
      const s = live(sprite.id)
      return [
        bytes(s.content),
        bytes(s.mask),
        bytes(s.composite),
        s.content.width,
        { ...s.transform },
        frame.extensionFor(sprite.id),
      ]
    }
    const before = state()
    await transform(sprite.id, { rotation: 100, x: 5 })
    const after = state()
    expectEq(live(sprite.id).content.width, H, 'width and height swapped')
    expectEq(
      frame.extensionFor(sprite.id),
      { left: 4, top: 1, right: 2, bottom: 3 },
      'the frame keeps its sides on the canvas',
    )
    stack.undo()
    expectEq(state(), before, 'undo')
    stack.redo()
    expectEq(state(), after, 'redo')
    stack.undo()
    expectEq(state(), before, 'undo again')
    frame.reset()
    doc.removeSprite(sprite.id)
  })

  await assert('the live node follows when the stored rotation did not change', async () => {
    const sprite = markedSprite()
    doc.addSprite(sprite)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const node = useStageBridge().activeStage()?.findOne(`.sprite-${sprite.id}`)
    if (!node) throw new Error('the sprite has no live node')
    // What Konva leaves behind after a drag across the opposite side edge.
    node.setAttrs({ rotation: -180, scaleX: 1, scaleY: -1 })
    await transform(sprite.id, { rotation: -180, scaleX: 1, scaleY: -1 })
    expectEq([node.rotation(), node.scaleX(), node.scaleY()], [0, -1, 1], 'node attributes')
    doc.removeSprite(sprite.id)
  })

  await assert('text boxes and pending sprites keep their rasters', async () => {
    const text = {
      content: 'a',
      fontId: 'inter',
      fontSize: 8,
      color: '#000000',
      bold: false,
      italic: false,
      align: 'left',
      verticalAlign: 'top',
    } as const
    for (const patch of [
      { text },
      { status: { kind: 'pending', jobId: 'orientation-job' as JobId } },
    ] satisfies Partial<CanvasSprite>[]) {
      const sprite = markedSprite(patch)
      const before = bytes(sprite.content)
      doc.addSprite(sprite)
      await transform(sprite.id, { rotation: -180, scaleX: 1, scaleY: -1 })
      const { transform: stored } = live(sprite.id)
      expectEq([stored.rotation, stored.scaleX], [0, -1], 'a mirror keeps the top edge')
      await transform(sprite.id, { rotation: 90, scaleX: 1, scaleY: 1 })
      expectEq(live(sprite.id).transform.rotation, 90, 'the rotation is kept')
      expectEq(bytes(live(sprite.id).content), before, 'the pixels are kept')
      doc.removeSprite(sprite.id)
    }
  })

  return results
}
