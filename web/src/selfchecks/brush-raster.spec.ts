// src/selfchecks/brush-raster.spec.ts
//
// Brush-stroke raster characterization + equivalence fixtures.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Fixed-path characterization of the brush raster pipeline, driven through
// the real pointer engine (`useBrushEngine`) with fixed settings, fixed
// point lists, and fixed target rasters: exact stamp-centre bytes,
// opacity-once commit ceiling, the click dab and drag ends, edge clipping, the
// mask reveal/erase ceiling behavior, byte-exact undo/redo round-trips,
// and preview cancellation. These checks are the equivalence oracle for
// the shared local-stroke rasterizer: the pointer path and the semantic
// rasterizer must reproduce the same raster bytes for the same local
// points and settings (the adapter-equivalence checks at the bottom).

import Konva from 'konva'
import type { Vector2 } from '@/types/canvas'
import type { BrushSettings, BrushTarget } from '@/types/brush'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'
import type { PaintStrokeCommand } from '@/types/command'
import { cloneRasterSurface, compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { useBrushEngine } from '@/composables/useBrushEngine'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useCommandStack } from '@/composables/useCommandStack'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { commitPreparedCommand } from '@/application/commit'
import { dispatch } from '@/application/agentBridge'
import { beginLocalStroke, rasterSurfacesEqual } from '@/tools/brush-stroke'
import type { CheckResult } from './sizes.spec'
import { neutralEffects } from '@/canvas/effects'

// ---------------------------------------------------------------------------
// Fixed fixtures
// ---------------------------------------------------------------------------

const SPRITE_W = 64
const SPRITE_H = 48

/** sizeRatio that resolves to an 8px local radius on a 64×48 target. */
const RADIUS_8_SETTINGS: BrushSettings = { sizeRatio: 16 / SPRITE_H, hardness: 1, opacity: 1 }
const CONTENT_COLOR = '#ff0000'
const BACKGROUND = { r: 20, g: 180, b: 60 }

function makeSprite(
  label: string,
  options: {
    content?: (surface: RasterSurface) => void
    mask?: (surface: RasterSurface) => void
    status?: CanvasSprite['status']
  } = {},
): CanvasSprite {
  const content = createRasterSurface(SPRITE_W, SPRITE_H)
  const mask = createRasterSurface(SPRITE_W, SPRITE_H)
  ;(options.content ?? paintBackground)(content)
  ;(options.mask ?? paintOpaqueMask)(mask)
  const composite = createRasterSurface(SPRITE_W, SPRITE_H)
  compositeThroughMask(content, mask, composite)
  return {
    id: `brush-raster-${label}` as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: options.status ?? { kind: 'idle' },
    provenance: null,
  }
}

function paintBackground(surface: RasterSurface): void {
  surface.ctx.fillStyle = `rgb(${BACKGROUND.r}, ${BACKGROUND.g}, ${BACKGROUND.b})`
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
  surface.markDirty()
}

function paintNothing(_surface: RasterSurface): void {
  // Leave the surface fully transparent.
}

function paintOpaqueMask(surface: RasterSurface): void {
  surface.ctx.fillStyle = 'rgb(255, 255, 255)'
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
  surface.markDirty()
}

function paintTransparentMask(surface: RasterSurface): void {
  // Fully transparent mask: an opaque white fill punched destination-out.
  surface.ctx.fillStyle = 'rgb(255, 255, 255)'
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
  surface.ctx.globalCompositeOperation = 'destination-out'
  surface.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
  surface.ctx.globalCompositeOperation = 'source-over'
  surface.markDirty()
}

// ---------------------------------------------------------------------------
// Engine driving — the pointer path with an identity stage/node transform,
// so the world points handed to the engine ARE the local raster points.
// ---------------------------------------------------------------------------

function driveEngineStroke(
  sprite: CanvasSprite,
  target: BrushTarget,
  settings: BrushSettings,
  points: Vector2[],
): PaintStrokeCommand {
  const stage = new Konva.Stage({
    container: document.createElement('div'),
    width: 512,
    height: 384,
  })
  try {
    const world = new Konva.Layer()
    stage.add(world)
    const group = new Konva.Group({ name: `sprite-${sprite.id}` })
    world.add(group)
    const engine = useBrushEngine()
    if (!engine.beginStroke(target, settings, points[0]!, stage)) {
      throw new Error('engine stroke failed to begin')
    }
    for (const point of points.slice(1)) {
      // Real pointermove events always include themselves in their
      // coalesced list; a bare constructed PointerEvent returns an EMPTY
      // list, so each synthetic event wraps itself the way the platform
      // delivers coalesced input.
      const raw = new PointerEvent('pointermove', { clientX: point.x, clientY: point.y })
      const coalesced = new PointerEvent('pointermove', {
        clientX: point.x,
        clientY: point.y,
        coalescedEvents: [raw],
      })
      engine.updateStroke(coalesced)
    }
    const command = engine.endStroke()
    if (!command) throw new Error('engine stroke produced no command')
    // The tool's pointer session commits the engine's command through the
    // prepared-command entry; the document write happens in the exec.
    commitPreparedCommand(command)
    return command
  } finally {
    stage.destroy()
  }
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

function pixelOf(surface: RasterSurface, x: number, y: number): [number, number, number, number] {
  const data = surface.ctx.getImageData(x, y, 1, 1).data
  return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 0]
}

function expectBytesEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${label}: dims differ (${a.width}×${a.height} vs ${b.width}×${b.height})`)
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export function runBrushRasterSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = (name: string, fn: () => void) => {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }

  const doc = useDocumentStore()
  const stack = useCommandStack()
  const prefs = useUiPrefs()
  const spritesSnapshot = [...doc.sprites.value]
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]
  const colorSnapshot = prefs.lastBrushColor.value
  // The engine resolves the content-stamp color through a FRESH
  // useLocalStorage instance per useUiPrefs() call, and the storage write
  // of a ref assignment is deferred — so the pre-stroke color is written
  // straight into localStorage as well, and restored both ways.
  function setBrushColorPref(color: string): void {
    localStorage.setItem('mlxdraw-last-brush-color', color)
    prefs.lastBrushColor.value = color
  }
  setBrushColorPref(CONTENT_COLOR)

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
    prefs.lastBrushColor.value = colorSnapshot
    localStorage.setItem('mlxdraw-last-brush-color', colorSnapshot)
  }

  const contentTarget = (sprite: CanvasSprite): BrushTarget => ({
    kind: 'sprite-content',
    spriteId: sprite.id,
    mode: 'paint',
  })
  const contentEraseTarget = (sprite: CanvasSprite): BrushTarget => ({
    kind: 'sprite-content',
    spriteId: sprite.id,
    mode: 'erase',
  })
  const revealTarget = (sprite: CanvasSprite): BrushTarget => ({
    kind: 'sprite-alpha',
    spriteId: sprite.id,
    mode: 'reveal',
  })
  const eraseTarget = (sprite: CanvasSprite): BrushTarget => ({
    kind: 'sprite-alpha',
    spriteId: sprite.id,
    mode: 'erase',
  })

  try {
    // -- content strokes ------------------------------------------------------

    assert('content stroke: exact opaque bytes at a hard stamp centre', () => {
      const sprite = makeSprite('exact')
      doc.addSprite(sprite)
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS }, [
        { x: 16, y: 24 },
        { x: 48, y: 24 },
      ])
      // Stroke opacity 1, hard disc, opaque red over opaque green: the
      // stamp centres are exactly the brush color, alpha 255.
      const centre = pixelOf(sprite.content, 16, 24)
      const expect: [number, number, number, number] = [255, 0, 0, 255]
      if (JSON.stringify(centre) !== JSON.stringify(expect)) {
        throw new Error(
          `stamp centre ${JSON.stringify(centre)}, expected ${JSON.stringify(expect)}`,
        )
      }
      // Untouched background far from the stroke.
      const far = pixelOf(sprite.content, 16, 4)
      if (far[0] !== BACKGROUND.r || far[1] !== BACKGROUND.g || far[3] !== 255) {
        throw new Error(`far pixel ${JSON.stringify(far)} changed`)
      }
    })

    assert('content stroke: identical inputs produce identical raster bytes', () => {
      const points: Vector2[] = [
        { x: 12, y: 12 },
        { x: 30, y: 30 },
        { x: 52, y: 16 },
      ]
      const spriteA = makeSprite('determinism-a')
      const spriteB = makeSprite('determinism-b')
      doc.addSprite(spriteA)
      doc.addSprite(spriteB)
      const commandA = driveEngineStroke(
        spriteA,
        contentTarget(spriteA),
        { ...RADIUS_8_SETTINGS, opacity: 0.6 },
        points,
      )
      const commandB = driveEngineStroke(
        spriteB,
        contentTarget(spriteB),
        { ...RADIUS_8_SETTINGS, opacity: 0.6 },
        points,
      )
      expectBytesEqual(commandA.after, commandB.after, 'two identical engine strokes')
      expectBytesEqual(spriteA.content, spriteB.content, 'two identical engine strokes, committed')
    })

    assert('content stroke: opacity applied once at commit, not per stamp', () => {
      const sprite = makeSprite('opacity-once', { content: paintNothing })
      doc.addSprite(sprite)
      // A long dense stroke onto a transparent raster: spacing 3.2 vs
      // radius 8 means every stamp overlaps its neighbours many times.
      // Per-stamp opacity would compound toward 255; the opacity-once
      // commit keeps the centre at the stroke ceiling (0.5·255 ≈ 128).
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS, opacity: 0.5 }, [
        { x: 8, y: 24 },
        { x: 56, y: 24 },
      ])
      const centre = pixelOf(sprite.content, 16, 24)
      if (Math.abs(centre[3]! - Math.round(0.5 * 255)) > 1) {
        const samples = [8, 16, 24, 30, 56].map(
          (x) => `${x}:${pixelOf(sprite.content, x, 24).join(',')}`,
        )
        throw new Error(
          `centre alpha ${centre[3]} — stamps compounded (expected ≈128); row ${samples.join(' ')}; colorPref=${localStorage.getItem('mlxdraw-last-brush-color')}`,
        )
      }
    })

    assert('content stroke: initial dab paints on pointerdown (click without drag)', () => {
      const sprite = makeSprite('initial-dab')
      doc.addSprite(sprite)
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS }, [{ x: 32, y: 24 }])
      const centre = pixelOf(sprite.content, 32, 24)
      const expect: [number, number, number, number] = [255, 0, 0, 255]
      if (JSON.stringify(centre) !== JSON.stringify(expect)) {
        throw new Error(`initial dab ${JSON.stringify(centre)}, expected ${JSON.stringify(expect)}`)
      }
    })

    assert('content stroke: a drag reaches the last input point', () => {
      const sprite = makeSprite('final-dab')
      doc.addSprite(sprite)
      // 15px travel with spacing 3.2: the last spaced stamp lands 12.8px from
      // the start (x 20.8), and its 8px radius covers the pointerup point
      // (23, 24).
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS }, [
        { x: 8, y: 24 },
        { x: 23, y: 24 },
      ])
      const tail = pixelOf(sprite.content, 23, 24)
      const expect: [number, number, number, number] = [255, 0, 0, 255]
      if (JSON.stringify(tail) !== JSON.stringify(expect)) {
        throw new Error(`final dab ${JSON.stringify(tail)}, expected ${JSON.stringify(expect)}`)
      }
    })

    assert('content stroke: out-of-bounds points clip, no throw', () => {
      const sprite = makeSprite('clipping')
      doc.addSprite(sprite)
      // Both dab centres sit outside the raster; their in-bounds halves
      // still paint (sampled points are 4–5px from each centre — well
      // inside the hard 8px disc).
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS }, [
        { x: -4, y: 24 },
        { x: 68, y: 24 },
      ])
      const expect: [number, number, number, number] = [255, 0, 0, 255]
      const leftEdge = pixelOf(sprite.content, 0, 24)
      const rightEdge = pixelOf(sprite.content, 63, 24)
      if (JSON.stringify(leftEdge) !== JSON.stringify(expect)) {
        throw new Error(`left edge ${JSON.stringify(leftEdge)}, expected ${JSON.stringify(expect)}`)
      }
      if (JSON.stringify(rightEdge) !== JSON.stringify(expect)) {
        throw new Error(
          `right edge ${JSON.stringify(rightEdge)}, expected ${JSON.stringify(expect)}`,
        )
      }
    })

    // -- mask strokes through the engine --------------------------------------

    assert('mask reveal through the engine lerps toward the stroke ceiling', () => {
      const sprite = makeSprite('reveal', { mask: paintTransparentMask })
      doc.addSprite(sprite)
      const settings: BrushSettings = { ...RADIUS_8_SETTINGS, opacity: 0.6 }
      driveEngineStroke(sprite, revealTarget(sprite), settings, [{ x: 32, y: 24 }])
      const first = pixelOf(sprite.mask, 32, 24)
      if (Math.abs(first[3]! - Math.round(0.6 * 255)) > 1) {
        throw new Error(`first reveal alpha ${first[3]}, expected ≈153`)
      }
      // A second identical stroke lerps toward the ceiling without
      // exceeding it: 153 + 0.6·255·(1 − 153/255) ≈ 214.
      driveEngineStroke(sprite, revealTarget(sprite), settings, [{ x: 32, y: 24 }])
      const second = pixelOf(sprite.mask, 32, 24)
      const expected = Math.round(153 + 0.6 * 255 * (1 - 153 / 255))
      if (Math.abs(second[3]! - expected) > 1) {
        throw new Error(`second reveal alpha ${second[3]}, expected ≈${expected}`)
      }
    })

    assert('mask erase through the engine subtracts alpha with the stroke ceiling', () => {
      const sprite = makeSprite('erase')
      doc.addSprite(sprite)
      driveEngineStroke(sprite, eraseTarget(sprite), { ...RADIUS_8_SETTINGS, opacity: 0.5 }, [
        { x: 32, y: 24 },
      ])
      const centre = pixelOf(sprite.mask, 32, 24)
      if (Math.abs(centre[3]! - Math.round(255 * 0.5)) > 1) {
        throw new Error(`erase alpha ${centre[3]}, expected ≈128`)
      }
    })

    // -- content erase (the eraser) -------------------------------------------

    assert('content erase subtracts content alpha with the stroke ceiling, mask untouched', () => {
      const sprite = makeSprite('content-erase')
      doc.addSprite(sprite)
      const maskBefore = cloneRasterSurface(sprite.mask)
      driveEngineStroke(
        sprite,
        contentEraseTarget(sprite),
        { ...RADIUS_8_SETTINGS, opacity: 0.5 },
        [{ x: 32, y: 24 }],
      )
      const centre = pixelOf(sprite.content, 32, 24)
      if (Math.abs(centre[3]! - Math.round(255 * 0.5)) > 1) {
        throw new Error(`content erase alpha ${centre[3]}, expected ≈128`)
      }
      const outside = pixelOf(sprite.content, 2, 2)
      if (outside[3] !== 255) throw new Error(`content outside the stroke alpha ${outside[3]}`)
      expectBytesEqual(sprite.mask, maskBefore, 'content erase leaves the mask untouched')
    })

    assert('content erase then paint: the new stroke shows (unlike a mask hide)', () => {
      const sprite = makeSprite('content-erase-repaint')
      doc.addSprite(sprite)
      const settings: BrushSettings = { ...RADIUS_8_SETTINGS }
      driveEngineStroke(sprite, contentEraseTarget(sprite), settings, [{ x: 32, y: 24 }])
      const erased = pixelOf(sprite.composite, 32, 24)
      if (erased[3] !== 0) throw new Error(`erased composite alpha ${erased[3]}, expected 0`)
      driveEngineStroke(sprite, contentTarget(sprite), settings, [{ x: 32, y: 24 }])
      const repainted = pixelOf(sprite.composite, 32, 24)
      const expect: [number, number, number, number] = [255, 0, 0, 255]
      if (JSON.stringify(repainted) !== JSON.stringify(expect)) {
        throw new Error(`repainted composite ${JSON.stringify(repainted)}, expected red`)
      }
    })

    assert('content erase: byte-exact undo/redo round-trip', () => {
      const sprite = makeSprite('undo-content-erase')
      doc.addSprite(sprite)
      const before = cloneRasterSurface(sprite.content)
      driveEngineStroke(
        sprite,
        contentEraseTarget(sprite),
        { ...RADIUS_8_SETTINGS, opacity: 0.6 },
        [
          { x: 12, y: 24 },
          { x: 44, y: 24 },
        ],
      )
      const after = cloneRasterSurface(sprite.content)
      stack.undo()
      expectBytesEqual(sprite.content, before, 'undo restores content')
      stack.redo()
      expectBytesEqual(sprite.content, after, 'redo replays content')
      stack.undo()
    })

    // -- undo/redo byte-exactness through the stack ----------------------------

    assert('content stroke: byte-exact undo/redo round-trip', () => {
      const sprite = makeSprite('undo-content')
      doc.addSprite(sprite)
      const before = cloneRasterSurface(sprite.content)
      driveEngineStroke(sprite, contentTarget(sprite), { ...RADIUS_8_SETTINGS, opacity: 0.5 }, [
        { x: 12, y: 24 },
        { x: 44, y: 24 },
      ])
      const after = cloneRasterSurface(sprite.content)
      stack.undo()
      expectBytesEqual(sprite.content, before, 'undo restores content')
      stack.redo()
      expectBytesEqual(sprite.content, after, 'redo replays content')
      stack.undo()
      expectBytesEqual(sprite.content, before, 'second undo restores content')
    })

    assert('mask strokes: byte-exact undo/redo round-trip (reveal + erase)', () => {
      for (const [label, targetOf, maskPaint] of [
        ['reveal', revealTarget, paintTransparentMask],
        ['erase', eraseTarget, paintOpaqueMask],
      ] as const) {
        const sprite = makeSprite(`undo-${label}`, { mask: maskPaint })
        doc.addSprite(sprite)
        const maskBefore = cloneRasterSurface(sprite.mask)
        driveEngineStroke(sprite, targetOf(sprite), { ...RADIUS_8_SETTINGS, opacity: 0.6 }, [
          { x: 16, y: 24 },
          { x: 44, y: 24 },
        ])
        const maskAfter = cloneRasterSurface(sprite.mask)
        stack.undo()
        expectBytesEqual(sprite.mask, maskBefore, `${label} undo restores mask`)
        stack.redo()
        expectBytesEqual(sprite.mask, maskAfter, `${label} redo replays mask`)
        stack.undo()
        expectBytesEqual(sprite.mask, maskBefore, `${label} second undo restores mask`)
      }
    })

    // -- cancellation -----------------------------------------------------------

    assert('cancelStroke drops the stroke: no command, live raster untouched', () => {
      const sprite = makeSprite('cancel')
      doc.addSprite(sprite)
      const before = cloneRasterSurface(sprite.content)
      const stage = new Konva.Stage({
        container: document.createElement('div'),
        width: 512,
        height: 384,
      })
      try {
        const world = new Konva.Layer()
        stage.add(world)
        const group = new Konva.Group({ name: `sprite-${sprite.id}` })
        world.add(group)
        const engine = useBrushEngine()
        engine.beginStroke(contentTarget(sprite), { ...RADIUS_8_SETTINGS }, { x: 16, y: 24 }, stage)
        engine.updateStroke(new PointerEvent('pointermove', { clientX: 40, clientY: 24 }))
        if (!engine.isActive) throw new Error('engine not active mid-stroke')
        engine.cancelStroke()
        if (engine.isActive) throw new Error('engine still active after cancel')
        expectBytesEqual(sprite.content, before, 'cancelled stroke left the live raster untouched')
        // -- pointer ↔ rasterizer adapter equivalence --------------------------------
        // The shared local-stroke rasterizer must reproduce the pointer path's
        // rasters byte-for-byte for the same local points and settings.

        assert('pointer engine and local rasterizer produce identical content rasters', () => {
          const points: Vector2[] = [
            { x: 12, y: 12 },
            { x: 30, y: 30 },
            { x: 52, y: 16 },
          ]
          const spritePointer = makeSprite('equiv-content-pointer')
          const spriteLocal = makeSprite('equiv-content-local')
          doc.addSprite(spritePointer)
          doc.addSprite(spriteLocal)
          const settings: BrushSettings = { ...RADIUS_8_SETTINGS, opacity: 0.6 }
          const pointerCommand = driveEngineStroke(
            spritePointer,
            contentTarget(spritePointer),
            settings,
            points,
          )
          const local = beginLocalStroke(
            contentTarget(spriteLocal),
            settings,
            CONTENT_COLOR,
            spriteLocal.content,
            points[0]!,
          )
          local.addPoints(points.slice(1))
          const localRasters = local.finish()
          expectBytesEqual(
            pointerCommand.after,
            localRasters.after,
            'content: pointer vs rasterizer after',
          )
          expectBytesEqual(
            pointerCommand.before,
            localRasters.before,
            'content: pointer vs rasterizer before',
          )
          // The two paths must also agree on whether the stroke changed
          // anything at all (the semantic no-op verdict is the rasterizer's).
          if (rasterSurfacesEqual(localRasters.before, localRasters.after)) {
            throw new Error('equivalence stroke reported no change; expected paint')
          }
        })

        assert('pointer engine and local rasterizer produce identical content erase', () => {
          const points: Vector2[] = [
            { x: 10, y: 24 },
            { x: 34, y: 18 },
            { x: 54, y: 30 },
          ]
          const spritePointer = makeSprite('equiv-erase-pointer')
          const spriteLocal = makeSprite('equiv-erase-local')
          doc.addSprite(spritePointer)
          doc.addSprite(spriteLocal)
          const settings: BrushSettings = { ...RADIUS_8_SETTINGS, opacity: 0.6 }
          const pointerCommand = driveEngineStroke(
            spritePointer,
            contentEraseTarget(spritePointer),
            settings,
            points,
          )
          const local = beginLocalStroke(
            contentEraseTarget(spriteLocal),
            settings,
            '',
            spriteLocal.content,
            points[0]!,
          )
          local.addPoints(points.slice(1))
          const localRasters = local.finish()
          expectBytesEqual(pointerCommand.after, localRasters.after, 'erase: pointer vs rasterizer')
        })

        assert('rasterizer verdict: content erase on transparent content is a byte no-op', () => {
          const sprite = makeSprite('noop-content-erase', { content: paintNothing })
          const local = beginLocalStroke(
            contentEraseTarget(sprite),
            { ...RADIUS_8_SETTINGS, opacity: 1 },
            '',
            sprite.content,
            { x: 32, y: 24 },
          )
          const { before, after } = local.finish()
          if (!rasterSurfacesEqual(before, after)) {
            throw new Error('content erase onto transparent content changed bytes')
          }
        })

        for (const [label, mode, maskPaint] of [
          ['reveal', 'reveal', paintTransparentMask],
          ['erase', 'erase', paintOpaqueMask],
        ] as const) {
          assert(
            `pointer engine and local rasterizer produce identical mask rasters (${label})`,
            () => {
              const points: Vector2[] = [
                { x: 10, y: 24 },
                { x: 34, y: 18 },
                { x: 54, y: 30 },
              ]
              const spritePointer = makeSprite(`equiv-mask-pointer-${label}`, { mask: maskPaint })
              const spriteLocal = makeSprite(`equiv-mask-local-${label}`, { mask: maskPaint })
              doc.addSprite(spritePointer)
              doc.addSprite(spriteLocal)
              const settings: BrushSettings = { ...RADIUS_8_SETTINGS, opacity: 0.6 }
              const pointerCommand = driveEngineStroke(
                spritePointer,
                { kind: 'sprite-alpha', spriteId: spritePointer.id, mode },
                settings,
                points,
              )
              const local = beginLocalStroke(
                { kind: 'sprite-alpha', spriteId: spriteLocal.id, mode },
                settings,
                '',
                spriteLocal.mask,
                points[0]!,
              )
              local.addPoints(points.slice(1))
              const localRasters = local.finish()
              expectBytesEqual(
                pointerCommand.after,
                localRasters.after,
                `${label}: pointer vs rasterizer after`,
              )
              expectBytesEqual(
                pointerCommand.before,
                localRasters.before,
                `${label}: pointer vs rasterizer before`,
              )
            },
          )
        }

        assert('rasterizer verdict: erase on a fully transparent mask is a byte no-op', () => {
          const sprite = makeSprite('noop-erase', { mask: paintTransparentMask })
          const before = cloneRasterSurface(sprite.mask)
          const local = beginLocalStroke(
            eraseTarget(sprite),
            { ...RADIUS_8_SETTINGS, opacity: 1 },
            '',
            sprite.mask,
            { x: 32, y: 24 },
          )
          const { after } = local.finish()
          if (!rasterSurfacesEqual(before, after)) {
            throw new Error('erase onto a fully transparent mask changed bytes')
          }
        })
      } finally {
        stage.destroy()
      }
    })
  } finally {
    restore()
  }

  const failed = results.filter((r) => !r.pass).length
  const summary = `[brush-raster] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
  return results
}

// ---------------------------------------------------------------------------
// Semantic ↔ pointer equivalence
//
// The semantic `sprite-paint-stroke` dispatch and the pointer engine must
// produce the same raster bytes for the same local points and settings:
// both paths feed the shared local-stroke rasterizer and commit through the
// one shared paint-command factory. Complements the adapter-equivalence
// checks above (engine ↔ rasterizer) with the bridge's actual entry point.
// ---------------------------------------------------------------------------

export async function runBrushSemanticEquivalenceSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
  const expectEq = (actual: unknown, expected: unknown, label: string): void => {
    const a = JSON.stringify(actual) ?? String(actual)
    const e = JSON.stringify(expected) ?? String(expected)
    if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
  }
  const contentTargetOf = (sprite: CanvasSprite): BrushTarget => ({
    kind: 'sprite-content',
    spriteId: sprite.id,
    mode: 'paint',
  })

  const doc = useDocumentStore()
  const stack = useCommandStack()
  const prefs = useUiPrefs()
  const spritesSnapshot = [...doc.sprites.value]
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]
  const colorSnapshot = prefs.lastBrushColor.value

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
    prefs.lastBrushColor.value = colorSnapshot
    localStorage.setItem('mlxdraw-last-brush-color', colorSnapshot)
  }

  try {
    const points: Vector2[] = [
      { x: 12, y: 12 },
      { x: 30, y: 30 },
      { x: 52, y: 16 },
    ]
    const settings: BrushSettings = { ...RADIUS_8_SETTINGS, opacity: 0.6 }

    await assert('semantic content stroke == pointer engine stroke (same bytes)', async () => {
      // The pointer path resolves the content-stamp color through the brush
      // color preference; pin it so both paths paint the same color.
      localStorage.setItem('mlxdraw-last-brush-color', CONTENT_COLOR)
      prefs.lastBrushColor.value = CONTENT_COLOR
      const spritePointer = makeSprite('semantic-content-pointer')
      const spriteSemantic = makeSprite('semantic-content-semantic')
      doc.addSprite(spritePointer)
      doc.addSprite(spriteSemantic)

      const pointerCommand = driveEngineStroke(
        spritePointer,
        contentTargetOf(spritePointer),
        settings,
        points,
      )
      const result = await dispatch({
        type: 'sprite-paint-stroke',
        target: {
          kind: 'sprite-content',
          spriteId: String(spriteSemantic.id),
          color: CONTENT_COLOR,
        },
        settings: {
          sizeRatio: settings.sizeRatio,
          hardness: settings.hardness,
          opacity: settings.opacity,
        },
        points,
      })
      if (result.status !== 'applied') {
        throw new Error(`semantic stroke did not apply: ${JSON.stringify(result)}`)
      }
      expectEq(
        (result.affectedSpriteIds ?? []).map(String),
        [String(spriteSemantic.id)],
        'semantic stroke reports its target',
      )
      expectBytesEqual(spriteSemantic.content, pointerCommand.after, 'content: semantic vs pointer')
    })

    await assert('semantic content erase == pointer engine stroke (same bytes)', async () => {
      const spritePointer = makeSprite('semantic-erase-pointer')
      const spriteSemantic = makeSprite('semantic-erase-semantic')
      doc.addSprite(spritePointer)
      doc.addSprite(spriteSemantic)
      const pointerCommand = driveEngineStroke(
        spritePointer,
        { kind: 'sprite-content', spriteId: spritePointer.id, mode: 'erase' },
        settings,
        points,
      )
      const result = await dispatch({
        type: 'sprite-paint-stroke',
        target: { kind: 'sprite-content', spriteId: String(spriteSemantic.id), mode: 'erase' },
        settings: {
          sizeRatio: settings.sizeRatio,
          hardness: settings.hardness,
          opacity: settings.opacity,
        },
        points,
      })
      if (result.status !== 'applied') {
        throw new Error(`semantic content erase did not apply: ${JSON.stringify(result)}`)
      }
      expectBytesEqual(spriteSemantic.content, pointerCommand.after, 'erase: semantic vs pointer')
    })

    for (const [label, mode, maskPaint] of [
      ['reveal', 'reveal', paintTransparentMask],
      ['erase', 'erase', paintOpaqueMask],
    ] as const) {
      await assert(`semantic mask stroke == pointer engine stroke (${label})`, async () => {
        const spritePointer = makeSprite(`semantic-mask-pointer-${label}`, { mask: maskPaint })
        const spriteSemantic = makeSprite(`semantic-mask-semantic-${label}`, { mask: maskPaint })
        doc.addSprite(spritePointer)
        doc.addSprite(spriteSemantic)

        const pointerCommand = driveEngineStroke(
          spritePointer,
          { kind: 'sprite-alpha', spriteId: spritePointer.id, mode },
          settings,
          points,
        )
        const result = await dispatch({
          type: 'sprite-paint-stroke',
          target: {
            kind: 'sprite-alpha',
            spriteId: String(spriteSemantic.id),
            mode,
          },
          settings: {
            sizeRatio: settings.sizeRatio,
            hardness: settings.hardness,
            opacity: settings.opacity,
          },
          points,
        })
        if (result.status !== 'applied') {
          throw new Error(`semantic ${label} stroke did not apply: ${JSON.stringify(result)}`)
        }
        expectBytesEqual(spriteSemantic.mask, pointerCommand.after, `${label}: semantic vs pointer`)
      })
    }
  } finally {
    restore()
  }

  const failed = results.filter((r) => !r.pass).length
  const summary = `[brush-semantic] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
  return results
}
