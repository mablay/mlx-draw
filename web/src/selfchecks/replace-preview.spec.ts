// src/selfchecks/replace-preview.spec.ts
//
// Self-check fixtures for the Replace and Blend preview: which sprite and
// shape the always-on tint shows for, per tool, mode, selection and sprite
// status; the tint's world placement equal to the result sprite's rect (a
// rotated, scaled sprite whose crop lies inside it) and the dashed outline's
// corners equal to the crop's world corners; the shape rebuilt when the
// mask is replaced and the mode switches, but not when the sprite moves;
// nothing shown for a refused shape; and the cost of building the shape on a
// sprite of about one megapixel.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { CheckResult } from './sizes.spec'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { reducedReplaceShape, replaceShape, type ReplaceShapeKind } from '@/canvas/replaceMask'
import {
  assembleSprite,
  buildReplacePendingSprite,
  createCanvasSpriteTriplet,
} from '@/canvas/sprite'
import { useDocumentStore } from '@/composables/useDocumentStore'
import {
  replaceTintPlacement,
  replaceTintTarget,
  useReplacePreview,
} from '@/composables/useReplacePreview'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs, type GenerationPanelMode } from '@/composables/useUiPrefs'
import type { CanvasSprite, SpriteId, Transform, Vector2 } from '@/types/canvas'
import type { ToolId } from '@/types/tool'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
}

function expectPointsNear(
  actual: Vector2[],
  expected: Vector2[],
  tol: number,
  label: string,
): void {
  expectEq(actual.length, expected.length, `${label}: corner count`)
  actual.forEach((p, i) => {
    const q = expected[i]!
    if (Math.abs(p.x - q.x) > tol || Math.abs(p.y - q.y) > tol) {
      throw new Error(
        `${label}: corner ${i} at ${p.x.toFixed(3)},${p.y.toFixed(3)}, expected ${q.x.toFixed(3)},${q.y.toFixed(3)}`,
      )
    }
  })
}

const IDENTITY: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }

/** A sprite with opaque content and a mask drawn by `paintMask` (white on transparent). */
function sprite(
  id: string,
  width: number,
  height: number,
  transform: Transform,
  paintMask: (ctx: CanvasRenderingContext2D) => void,
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = 'rgb(200, 60, 40)'
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.content.markDirty()
  triplet.mask.ctx.clearRect(0, 0, width, height)
  triplet.mask.ctx.fillStyle = 'white'
  paintMask(triplet.mask.ctx)
  triplet.mask.markDirty()
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

function disc(cx: number, cy: number, r: number): (ctx: CanvasRenderingContext2D) => void {
  return (ctx) => {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fill()
  }
}

/** A soft-edged disc: Blend has an edge to work on. */
function softDisc(cx: number, cy: number, r0: number, r1: number) {
  return (ctx: CanvasRenderingContext2D) => {
    const g = ctx.createRadialGradient(cx, cy, r0, cx, cy, r1)
    g.addColorStop(0, 'rgba(255,255,255,1)')
    g.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  }
}

/** The world corners of a `width`×`height` raster placed by `transform`. */
function worldCorners(transform: Transform, width: number, height: number): Vector2[] {
  const world = spriteWorldTransform({ transform } as CanvasSprite)
  return [
    world.point({ x: 0, y: 0 }),
    world.point({ x: width, y: 0 }),
    world.point({ x: width, y: height }),
    world.point({ x: 0, y: height }),
  ]
}

function targetChecks(results: CheckResult[]): void {
  const idle = sprite('tint-idle', 64, 64, IDENTITY, disc(32, 32, 16))
  const pending: CanvasSprite = {
    ...sprite('tint-pending', 64, 64, IDENTITY, disc(32, 32, 16)),
    status: { kind: 'pending', jobId: 'job-tint' } as CanvasSprite['status'],
  }
  const sprites = [idle, pending]
  const one = new Set([idle.id])
  const cases: {
    name: string
    tool: ToolId
    mode: GenerationPanelMode
    ids: ReadonlySet<SpriteId>
    expected: ReplaceShapeKind | null
  }[] = [
    {
      name: 'Generate tool, Replace',
      tool: 'generate',
      mode: 'replace',
      ids: one,
      expected: 'replace',
    },
    { name: 'Generate tool, Blend', tool: 'generate', mode: 'blend', ids: one, expected: 'blend' },
    { name: 'Generate tool, Refine', tool: 'generate', mode: 'refine', ids: one, expected: null },
    {
      name: 'Generate tool, Generate',
      tool: 'generate',
      mode: 'generate',
      ids: one,
      expected: null,
    },
    { name: 'Brush tool, Replace', tool: 'brush', mode: 'replace', ids: one, expected: null },
    { name: 'Select tool, Blend', tool: 'select', mode: 'blend', ids: one, expected: null },
    {
      name: 'two sprites selected',
      tool: 'generate',
      mode: 'replace',
      ids: new Set([idle.id, pending.id]),
      expected: null,
    },
    { name: 'nothing selected', tool: 'generate', mode: 'replace', ids: new Set(), expected: null },
    {
      name: 'a pending sprite selected',
      tool: 'generate',
      mode: 'replace',
      ids: new Set([pending.id]),
      expected: null,
    },
  ]
  for (const c of cases) {
    const target = replaceTintTarget(c.tool, c.mode, c.ids, sprites)
    const actual = target ? target.kind : null
    const pass = actual === c.expected && (target === null || target.sprite.id === idle.id)
    results.push({
      name: `tint target: ${c.name}`,
      pass,
      actual: String(actual),
      expected: String(c.expected),
    })
  }
}

function placementChecks(results: CheckResult[]): void {
  const check = (name: string, fn: () => void) => {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }

  for (const kind of ['replace', 'blend'] as const) {
    check(`${kind}: the tint lies on the result sprite's rect; the outline is the crop`, () => {
      // Rotated and scaled; a small shape on a large sprite, so the crop lies inside it.
      const source = sprite(
        `tint-placement-${kind}`,
        800,
        600,
        { x: 140, y: -60, scaleX: 0.6, scaleY: 0.45, rotation: 27 },
        kind === 'replace' ? disc(300, 260, 60) : softDisc(300, 260, 50, 70),
      )
      const reduced = reducedReplaceShape(source, kind, null)
      const full = replaceShape(source, kind, null)
      if (!reduced.ok || !full.ok) throw new Error('shape refused')
      const { crop } = full.shape
      expectEq(reduced.shape.crop, crop, 'the reduced copy shares the crop')
      expectTrue(
        crop.margins.left < 0 && crop.margins.top < 0 && crop.margins.right < 0,
        'the crop lies inside the sprite',
      )

      const result = buildReplacePendingSprite(
        source,
        'job-placement' as never,
        createRasterSurface(crop.width, crop.height),
        {
          mode: 'redraw',
          variant: kind,
          prompt: '',
          model: 'm',
          seed: 0,
          seedMode: 'fixed',
          parentSpriteId: source.id,
        },
        full.shape.mask,
        crop.margins,
        kind,
      )
      const resultCorners = worldCorners(result.transform, crop.width, crop.height)

      const { mask } = reduced.shape
      const placement = replaceTintPlacement(source, crop, mask.width, mask.height)
      expectPointsNear(
        worldCorners(placement.transform, mask.width, mask.height),
        resultCorners,
        1e-6,
        'tint rect = result rect',
      )
      expectEq(placement.transform.rotation, result.transform.rotation, 'rotation')

      const world = spriteWorldTransform(source)
      const m = crop.margins
      const cropCorners = [
        world.point({ x: -m.left, y: -m.top }),
        world.point({ x: source.content.width + m.right, y: -m.top }),
        world.point({ x: source.content.width + m.right, y: source.content.height + m.bottom }),
        world.point({ x: -m.left, y: source.content.height + m.bottom }),
      ]
      expectPointsNear(placement.outline, cropCorners, 1e-6, 'outline = crop corners')
      expectPointsNear(placement.outline, resultCorners, 1e-6, 'outline = result rect')
    })
  }
}

/**
 * Let state changes reach every reader: each `useUiPrefs()` call holds its
 * own storage-synced ref, and the instances sync on the next tick.
 */
async function settle(): Promise<void> {
  await nextTick()
  await nextTick()
}

/** Run `body` with only `sprites` in the document, then restore tool, mode, selection and sprites. */
async function withPreviewFixture(
  sprites: CanvasSprite[],
  body: () => Promise<void> | void,
): Promise<void> {
  const doc = useDocumentStore()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const toolSnapshot = session.activeTool.value
  const modeSnapshot = prefs.lastGenerationMode.value
  try {
    for (const s of spritesSnapshot) doc.removeSprite(s.id)
    for (const s of sprites) doc.addSprite(s)
    await body()
  } finally {
    // A copy: removing sprites changes the live list.
    for (const s of doc.sprites.value.slice()) doc.removeSprite(s.id)
    for (const s of spritesSnapshot) doc.addSprite(s)
    session.replaceSelection([...selectionSnapshot])
    session.setActiveTool(toolSnapshot)
    prefs.lastGenerationMode.value = modeSnapshot
  }
}

async function recomputeChecks(results: CheckResult[]): Promise<void> {
  const check = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }

  await check('the shape is rebuilt on a mask edit and a mode switch, not on a move', () =>
    withPreviewFixture(
      [sprite('tint-live', 400, 300, IDENTITY, softDisc(200, 150, 60, 80))],
      async () => {
        const doc = useDocumentStore()
        const session = useSessionState()
        const prefs = useUiPrefs()
        const id = 'tint-live' as SpriteId
        session.setActiveTool('generate')
        prefs.lastGenerationMode.value = 'replace'
        session.replaceSelection([id])
        useReplaceArea().setArea(id, doc.sprites.value.find((o) => o.id === id)!.mask)
        await settle()
        const preview = useReplacePreview()
        expectEq(preview.tint.value, null, 'nothing shows while the pointer is off the panel')
        preview.setHover('panel')

        const first = preview.tint.value
        if (!first) throw new Error('no tint in Replace mode')
        expectEq(preview.target.value?.kind, 'replace', 'target kind')

        doc.applyTransforms([{ spriteId: id, transform: { ...IDENTITY, x: 50, rotation: 10 } }])
        await settle()
        const moved = preview.tint.value
        if (!moved) throw new Error('no tint after the move')
        expectTrue(moved.surface === first.surface, 'a move keeps the built shape')
        expectTrue(moved.transform.x !== first.transform.x, 'a move re-places the tint')
        expectEq(moved.transform.rotation, 10, 'the tint follows the rotation')

        prefs.lastGenerationMode.value = 'blend'
        await settle()
        const blend = preview.tint.value
        if (!blend) throw new Error('no tint in Blend mode')
        expectTrue(blend.surface !== moved.surface, 'a mode switch rebuilds the shape')

        const sprite = doc.sprites.value.find((o) => o.id === id)!
        const mask = createRasterSurface(sprite.mask.width, sprite.mask.height)
        mask.ctx.drawImage(sprite.mask.canvas, 0, 0)
        mask.ctx.fillStyle = 'white'
        mask.ctx.fillRect(0, 0, 40, 40)
        doc.setSpriteMask(id, mask)
        await settle()
        const edited = preview.tint.value
        if (!edited) throw new Error('no tint after the mask edit')
        expectTrue(edited.surface !== blend.surface, 'a mask edit rebuilds the shape')

        prefs.lastGenerationMode.value = 'refine'
        await settle()
        expectEq(preview.tint.value, null, 'Refine shows no tint of its own here')
        prefs.lastGenerationMode.value = 'replace'
        session.setActiveTool('brush')
        await settle()
        expectEq(preview.tint.value, null, 'another tool shows no tint')
        preview.setHover(null)
      },
    ),
  )

  await check('a refused shape shows nothing', () =>
    withPreviewFixture(
      [
        sprite('tint-empty', 200, 200, IDENTITY, () => {}),
        sprite('tint-full', 200, 200, IDENTITY, (ctx) => ctx.fillRect(0, 0, 200, 200)),
      ],
      async () => {
        const session = useSessionState()
        const prefs = useUiPrefs()
        session.setActiveTool('generate')
        const preview = useReplacePreview()
        prefs.lastGenerationMode.value = 'replace'
        session.replaceSelection(['tint-empty' as SpriteId])
        await settle()
        preview.setHover('panel')
        expectEq(preview.tint.value, null, 'Replace without an area')
        prefs.lastGenerationMode.value = 'blend'
        session.replaceSelection(['tint-full' as SpriteId])
        await settle()
        expectEq(preview.tint.value, null, 'another selection ends the preview')
        preview.setHover(null)
        preview.setHover('panel')
        await settle()
        expectEq(preview.tint.value, null, 'Blend on a mask with no edge')
        prefs.lastGenerationMode.value = 'replace'
        useReplaceArea().selectSpriteShape('tint-full' as SpriteId)
        await settle()
        expectTrue(preview.tint.value !== null, 'Replace on the sprite shape shows the whole rect')
        preview.setHover(null)
      },
    ),
  )
}

/** The cost of building the reduced shape on a sprite of about one megapixel. */
function costChecks(results: CheckResult[]): void {
  for (const kind of ['replace', 'blend'] as const) {
    const source = sprite(`tint-cost-${kind}`, 1152, 896, IDENTITY, softDisc(576, 448, 200, 240))
    reducedReplaceShape(source, kind, null) // warm-up
    const runs = 5
    const t0 = performance.now()
    for (let i = 0; i < runs; i++) reducedReplaceShape(source, kind, null)
    const ms = (performance.now() - t0) / runs
    console.log(`[replace-preview] ${kind} reduced shape on 1152x896: ${ms.toFixed(1)} ms`)
    results.push({
      name: `${kind}: reduced shape on a 1 MP sprite builds in under 500 ms`,
      pass: ms < 500,
      actual: `${ms.toFixed(1)} ms`,
      expected: '< 500 ms',
    })
  }
}

export async function runReplacePreviewSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  targetChecks(results)
  placementChecks(results)
  await recomputeChecks(results)
  costChecks(results)
  for (const result of results) {
    const message = `[replace-preview] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  return results
}
