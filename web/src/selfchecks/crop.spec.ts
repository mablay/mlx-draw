// src/selfchecks/crop.spec.ts
//
// Self-check for cropping a sprite (@doc docs/frontend/crop.md): the raster
// size on both sides of 0.8 MP, kept pixels bit-identical when the raster is
// left alone, the picture unchanged on the canvas when it is not (rotated,
// mirrored, stretched, blurred), what a crop refuses, undo and redo, the
// Replace area dropped with the old pixels, and the Crop tool's session: it
// follows the selection, never frames outside the sprite, asks for a sprite
// when it has none, and holds back undo.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { describeAction, dispatch } from '@/application/agentBridge'
import { croppedSpriteDims } from '@/backend/sizes'
import { neutralEffects } from '@/canvas/effects'
import { planCrop } from '@/canvas/crop'
import { spriteWorldTransform } from '@/canvas/geometry'
import { createOpaqueMask, createRasterSurface } from '@/canvas/raster'
import { flattenDocument } from '@/canvas/render'
import { assembleSprite } from '@/canvas/sprite'
import { compositeThroughMask } from '@/canvas/raster'
import { defaultSpriteText } from '@/canvas/text'
import { useCrop } from '@/composables/useCrop'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import type {
  CanvasSprite,
  Document,
  DocumentId,
  RasterSurface,
  SpriteId,
  SpriteMargins,
  Transform,
} from '@/types/canvas'
import type { CheckResult } from './sizes.spec'

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
}

const PLACED: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }

/** A sprite with a smooth coloured picture, so a shift of a pixel or two shows as a colour change. */
function pictureSprite(
  id: string,
  width: number,
  height: number,
  transform: Partial<Transform> = {},
): CanvasSprite {
  const content = createRasterSurface(width, height)
  const across = content.ctx.createLinearGradient(0, 0, width, 0)
  across.addColorStop(0, 'rgb(255, 0, 40)')
  across.addColorStop(0.5, 'rgb(20, 220, 40)')
  across.addColorStop(1, 'rgb(20, 0, 255)')
  content.ctx.fillStyle = across
  content.ctx.fillRect(0, 0, width, height)
  const down = content.ctx.createLinearGradient(0, 0, 0, height)
  down.addColorStop(0, 'rgba(255, 255, 255, 0.8)')
  down.addColorStop(1, 'rgba(0, 0, 0, 0.8)')
  content.ctx.fillStyle = down
  content.ctx.fillRect(0, 0, width, height)
  const mask = createOpaqueMask(width, height)
  return assembleSprite(
    { content, mask, composite: compositeThroughMask(content, mask) },
    {
      id: id as SpriteId,
      name: id,
      transform: { ...PLACED, ...transform },
      opacity: 1,
      visible: true,
      status: { kind: 'idle' },
      provenance: null,
    },
  )
}

function bytes(surface: RasterSurface): Uint8ClampedArray {
  return surface.ctx.getImageData(0, 0, surface.width, surface.height).data
}

function sameBytes(a: RasterSurface, b: RasterSurface): boolean {
  if (a.width !== b.width || a.height !== b.height) return false
  const x = bytes(a)
  const y = bytes(b)
  return x.every((value, i) => value === y[i])
}

function flat(sprite: CanvasSprite, size: number): RasterSurface {
  const doc: Document = {
    id: 'crop-spec' as DocumentId,
    name: 'crop',
    sprites: [sprite],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: false,
      canvasWidth: size,
      canvasHeight: size,
    },
  }
  return flattenDocument(doc)
}

function rgba(surface: RasterSurface, x: number, y: number): number[] {
  return [...surface.ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data]
}

/**
 * The flattened canvas before and after a crop, compared on a grid of points
 * of the kept rect, `inset` (a share of it) in from its edges.
 */
function expectSamePicture(
  before: RasterSurface,
  after: RasterSurface,
  source: CanvasSprite,
  cut: SpriteMargins,
  inset: number,
  label: string,
): void {
  const world = spriteWorldTransform(source)
  const w = source.content.width - cut.left - cut.right
  const h = source.content.height - cut.top - cut.bottom
  for (let i = 0; i <= 8; i++) {
    for (let j = 0; j <= 8; j++) {
      const p = world.point({
        x: cut.left + w * (inset + ((1 - 2 * inset) * i) / 8),
        y: cut.top + h * (inset + ((1 - 2 * inset) * j) / 8),
      })
      const a = rgba(before, p.x, p.y)
      const b = rgba(after, p.x, p.y)
      expectEq(a[3], 255, `${label}: the sample lies on the picture`)
      if (a.some((value, k) => Math.abs(value - b[k]!) > 6)) {
        throw new Error(`${label} at ${p.x.toFixed(1)},${p.y.toFixed(1)}: ${a} became ${b}`)
      }
    }
  }
}

const CASES: { label: string; size: [number, number]; transform: Partial<Transform> }[] = [
  { label: 'plain', size: [1024, 768], transform: { x: 40, y: 60, scaleX: 0.6, scaleY: 0.6 } },
  {
    label: 'rotated',
    size: [900, 900],
    transform: { x: 420, y: 60, scaleX: 0.5, scaleY: 0.5, rotation: 33 },
  },
  {
    label: 'mirrored',
    size: [1000, 700],
    transform: { x: 700, y: 80, scaleX: -0.6, scaleY: 0.7, rotation: -8 },
  },
  { label: 'stretched', size: [640, 900], transform: { x: 30, y: 40, scaleX: 1.1, scaleY: 0.5 } },
]
const CUT: SpriteMargins = { left: 101, top: 57, right: 180, bottom: 93 }

export async function runCropSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: String(error), expected: 'pass' })
    }
  }
  const store = useDocumentStore()
  const session = useSessionState()
  const crop = useCrop()

  /** The live sprite, after replacing the document's sprites with `sprite`, selected. */
  const place = (sprite: CanvasSprite): CanvasSprite => {
    session.setActiveTool('select')
    store.sprites.value.splice(0)
    store.addSprite(sprite)
    session.replaceSelection([sprite.id])
    return store.sprites.value[0]!
  }
  const cropBy = async (id: SpriteId, cut: SpriteMargins): Promise<string> =>
    (await dispatch({ type: 'sprite-crop', spriteId: id, ...cut })).status

  await assert('raster size: kept from 0.8 MP up, about 1 MP below, never coarser', () => {
    const dims = (w: number, h: number, sx = 1, sy = 1) =>
      croppedSpriteDims({ width: w, height: h }, { width: w * sx, height: h * sy })
    expectEq(dims(1024, 820), { width: 1024, height: 820 }, 'just above 0.8 MP')
    expectEq(dims(1024, 819), { width: 1152, height: 896 }, 'just below 0.8 MP')
    expectEq(dims(600, 500), { width: 1152, height: 960 }, '600 × 500')
    expectEq(dims(600, 500, 0.1, 0.1), { width: 1152, height: 960 }, 'the size on the canvas')
    expectEq(dims(500, 500, 2, 1), { width: 1472, height: 704 }, 'the shape on the canvas')
    expectEq(dims(1200, 300, 1, 4), { width: 1200, height: 300 }, 'coarser across: kept')
  })

  await assert('from 0.8 MP up the kept pixels are bit-identical', async () => {
    const sprite = place(pictureSprite('exact', 1200, 1000, { x: 5, y: 7 }))
    const { content } = sprite
    expectEq(await cropBy(sprite.id, { left: 100, top: 50, right: 50, bottom: 0 }), 'applied', '')
    const expected = createRasterSurface(1050, 950)
    expected.ctx.drawImage(content.canvas, -100, -50)
    expectTrue(sameBytes(sprite.content, expected), 'content differs')
    expectEq(sprite.transform, { ...PLACED, x: 105, y: 57 }, 'transform')
  })

  for (const { label, size, transform } of CASES) {
    await assert(`a finer raster looks the same on the canvas: ${label}`, async () => {
      const source = pictureSprite(label, ...size, transform)
      const before = flat(source, 1100)
      const sprite = place(pictureSprite(label, ...size, transform))
      expectEq(await cropBy(sprite.id, CUT), 'applied', 'status')
      const kept = [size[0] - CUT.left - CUT.right, size[1] - CUT.top - CUT.bottom]
      expectTrue(sprite.content.width > kept[0]! && sprite.content.height > kept[1]!, 'finer')
      expectSamePicture(before, flat(sprite, 1100), source, CUT, 0.01, label)
      const { width, height } = sprite.content
      for (const [x, y] of [
        [0, 0],
        [width - 1, 0],
        [0, height - 1],
        [width - 1, height - 1],
        [width >> 1, 0],
      ] as const) {
        expectEq(rgba(sprite.composite, x, y)[3], 255, `edge pixel ${x},${y} stays opaque`)
      }
      // The cut-away side is gone.
      const gone = spriteWorldTransform(source).point({ x: CUT.left - 8, y: size[1] / 2 })
      expectEq(rgba(flat(sprite, 1100), gone.x, gone.y)[3], 0, 'outside the frame')
    })
  }

  await assert('a blur looks the same on a finer raster', async () => {
    const blurred = (): CanvasSprite => {
      const sprite = pictureSprite('blurred', 1024, 768, { x: 20, y: 20, scaleX: 0.8, scaleY: 0.8 })
      // Hard stripes: a wrong radius shows in their contrast.
      sprite.content.ctx.fillStyle = '#fff'
      for (let x = 0; x < 1024; x += 48) sprite.content.ctx.fillRect(x, 0, 24, 768)
      compositeThroughMask(sprite.content, sprite.mask, sprite.composite)
      return { ...sprite, effects: { ...neutralEffects(), blur: 9 } }
    }
    const source = blurred()
    const sprite = place(blurred())
    expectEq(await cropBy(sprite.id, CUT), 'applied', 'status')
    expectTrue(sprite.effects.blur > 9, `blur grew with the raster (${sprite.effects.blur})`)
    expectSamePicture(flat(source, 900), flat(sprite, 900), source, CUT, 0.1, 'blurred')
  })

  await assert('undo and redo restore rasters, placement and blur exactly', async () => {
    const sprite = place(pictureSprite('undone', 800, 700, { x: 9, y: 8, scaleX: 1.5 }))
    sprite.effects.blur = 5
    const start = { content: sprite.content, mask: sprite.mask, transform: { ...sprite.transform } }
    const copy = bytes(start.content).slice()
    await cropBy(sprite.id, CUT)
    const after = { content: sprite.content, transform: { ...sprite.transform } }
    const { blur } = sprite.effects
    await dispatch({ type: 'history-undo' })
    expectTrue(sprite.content === start.content && sprite.mask === start.mask, 'old rasters')
    expectTrue(
      bytes(sprite.content).every((value, i) => value === copy[i]),
      'old pixels',
    )
    expectEq([sprite.composite.width, sprite.composite.height], [800, 700], 'composite size')
    expectEq([sprite.transform, sprite.effects.blur], [start.transform, 5], 'placement and blur')
    await dispatch({ type: 'history-redo' })
    expectTrue(sprite.content === after.content, 'redo rasters')
    expectEq([sprite.transform, sprite.effects.blur], [after.transform, blur], 'redo placement')
  })

  await assert(
    'a crop drops the Replace area, even when the raster size comes out equal',
    async () => {
      const sprite = place(pictureSprite('area', 1024, 1024))
      const area = useReplaceArea()
      area.setArea(sprite.id, createOpaqueMask(1024, 1024))
      expectTrue(area.targetFor(sprite.id) !== null, 'an area to begin with')
      await cropBy(sprite.id, { left: 124, top: 124, right: 0, bottom: 0 })
      expectEq([sprite.content.width, sprite.content.height], [1024, 1024], 'same raster size')
      expectEq(area.targetFor(sprite.id), null, 'area')
      expectEq(area.canUndo(sprite.id), false, 'area history')
    },
  )

  await assert('refused: text boxes, hidden sprites, too little left, bad sides', async () => {
    const none = { left: 0, top: 0, right: 0, bottom: 0 }
    const sprite = place(pictureSprite('refused', 400, 300))
    const status = async (cut: Partial<SpriteMargins>) => cropBy(sprite.id, { ...none, ...cut })
    expectEq(await status({ left: 200, right: 137 }), 'rejected', '63 pixels left')
    expectEq(await status({ left: -5 }), 'rejected', 'outward')
    expectEq(await status({ left: 1.5 }), 'rejected', 'part of a pixel')
    expectEq(await status({}), 'no-op', 'nothing cut')
    sprite.visible = false
    expectEq(await status({ left: 10 }), 'rejected', 'hidden')
    sprite.visible = true
    sprite.text = defaultSpriteText(400, 300)
    expectEq(await status({ left: 10 }), 'rejected', 'text box')
    sprite.text = null
    expectEq(planCrop(sprite, { ...none, left: 336 })?.kept, { width: 64, height: 300 }, '64 left')
    expectTrue(describeAction('sprite-crop').ok, 'described')
  })

  await assert(
    'the tool frames the selected sprite, inward only, and leaves after applying',
    async () => {
      const sprite = place(pictureSprite('session', 1200, 1000))
      session.setActiveTool('crop')
      expectEq([crop.sprite.value?.id, crop.picking.value], [sprite.id, false], 'framing')
      expectEq(crop.currentAction(), null, 'nothing to apply yet')
      crop.setExtension(sprite.id, { left: 40, top: -30, right: -20.0, bottom: 5 })
      expectEq(crop.extension.value, { left: 0, top: -30, right: -20, bottom: 0 }, 'inward only')
      expectEq(describeAction('history-undo', { type: 'history-undo' }).ok, true, 'described')
      expectEq((await dispatch({ type: 'history-undo' })).status, 'rejected', 'undo held back')
      const action = crop.currentAction()
      expectTrue(action !== null, 'an action')
      expectEq((await dispatch(action)).status, 'applied', 'applied')
      expectEq([sprite.content.width, sprite.content.height], [1180, 970], 'cropped')
      expectEq(session.activeTool.value, 'select', 'tool')
      session.setActiveTool('crop')
      crop.setExtension(sprite.id, { left: -50, top: 0, right: 0, bottom: 0 })
      crop.cancel()
      session.setActiveTool('crop')
      expectEq(crop.plan.value, null, 'a cancelled frame is gone')
      session.setActiveTool('select')
    },
  )

  await assert('without a usable sprite the tool asks for one, and a click picks it', () => {
    const sprite = place(pictureSprite('picked', 300, 300))
    session.clearSelection()
    session.setActiveTool('crop')
    expectEq([crop.picking.value, crop.textSelected.value], [true, false], 'asks')
    crop.pick(sprite.id)
    expectEq(crop.sprite.value?.id, sprite.id, 'picked')
    crop.setExtension(sprite.id, { left: -50, top: 0, right: 0, bottom: 0 })
    store.setSpriteContent(sprite.id, createRasterSurface(300, 300))
    expectEq(crop.plan.value, null, 'other pixels void the frame')
    sprite.text = defaultSpriteText(300, 300)
    expectEq([crop.picking.value, crop.textSelected.value], [true, true], 'text box')
    session.setActiveTool('select')
  })

  for (const result of results) {
    if (!result.pass) console.error(`[crop] FAIL ${result.name} — ${result.actual}`)
  }
  return results
}
