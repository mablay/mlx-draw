// src/selfchecks/liquify.spec.ts
//
// Dev-only self-check for Liquify (@doc docs/liquify.md), needing no backend.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Everything is real — the grid, the WebGL warp, the `liquify` action, the
// command stack and the session. Asserts:
//  - a warp stamp moves the centre vertex by force × drag; border vertices
//    never move; restore and replay return to the pristine grid; smooth
//    lowers the roughness of a jagged field;
//  - a sprite-scope warp shifts known pixels of both content and mask, keeps
//    the sprite's id and rect, and one undo restores both rasters exactly;
//  - a rect-scope warp adds one new sprite on top at the rect, leaves no
//    frame behind and the sprite underneath untouched; undo removes it;
//  - a session reaches editing, strokes undo and redo inside it without
//    touching the command stack, Esc tears it down once, and Apply commits
//    one command; framing places and removes the transient frame.

import { nextTick } from 'vue'
import { compositeThroughMask } from '@/canvas/raster'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import {
  applyStamp,
  createLiquifyGrid,
  isIdentity,
  replayStrokes,
  type LiquifyGrid,
} from '@/canvas/liquify-mesh'
import type { CanvasSprite, SpriteId } from '@/types/canvas'
import type { LiquifyStroke } from '@/types/liquify'
import { dispatchAction, isAvailable } from '@/application/actions'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useLiquify } from '@/composables/useLiquify'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function expectTrue(value: boolean, label: string): void {
  if (!value) throw new Error(label)
}

const W = 128
const H = 96

let counter = 0

/**
 * R = 2x, G = 2y, B = 128, opaque content; the mask is opaque on the left
 * half and half-transparent on the right, so a horizontal warp shows in both.
 */
function gradientSprite(label: string): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(W, H)
  const image = triplet.content.ctx.createImageData(W, H)
  const alpha = triplet.mask.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = (y * W + x) * 4
      image.data[at] = 2 * x
      image.data[at + 1] = 2 * y
      image.data[at + 2] = 128
      image.data[at + 3] = 255
      alpha.data[at] = 255
      alpha.data[at + 1] = 255
      alpha.data[at + 2] = 255
      alpha.data[at + 3] = x < 64 ? 255 : 128
    }
  }
  triplet.content.ctx.putImageData(image, 0, 0)
  triplet.mask.ctx.putImageData(alpha, 0, 0)
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  counter++
  return {
    id: `liquify-spec-${label}-${counter}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function rgbaAt(canvas: { ctx: CanvasRenderingContext2D }, x: number, y: number): number[] {
  return Array.from(canvas.ctx.getImageData(x, y, 1, 1).data)
}

function allPixels(surface: {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
}): number[] {
  return Array.from(surface.ctx.getImageData(0, 0, surface.width, surface.height).data)
}

/** Sum of squared differences between neighbouring displacements: how jagged the field is. */
function roughness(grid: LiquifyGrid): number {
  let sum = 0
  const { cols, rows, positions: p, identity: id } = grid
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols - 1; col++) {
      const a = row * cols + col
      const b = a + 1
      const dax = p[a * 2]! - id[a * 2]!
      const dbx = p[b * 2]! - id[b * 2]!
      sum += (dax - dbx) ** 2
    }
  }
  return sum
}

const warpRight = (x: number, y: number, dx: number, radius: number): LiquifyStroke => ({
  mode: 'warp',
  radius,
  force: 1,
  stamps: [{ x, y, dx, dy: 0 }],
})

export async function runLiquifySelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const liquify = useLiquify()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((g) => ({ ...g, spriteIds: [...g.spriteIds] }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const toolSnapshot = session.activeTool.value
  const prefsSnapshot = {
    mode: prefs.liquifyMode.value,
    size: prefs.liquifySizeRatio.value,
    force: prefs.liquifyForce.value,
  }
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  async function assert(name: string, fn: () => Promise<void> | void): Promise<void> {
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

  function reset(): void {
    if (liquify.active.value) liquify.cancel()
    session.setActiveTool('select')
    doc.sprites.value.length = 0
    doc.groups.value.length = 0
    session.clearSelection()
    stack.stack.value.undoable.length = 0
    stack.stack.value.redoable.length = 0
  }

  const frame = (): Promise<unknown> => new Promise((resolve) => requestAnimationFrame(resolve))

  try {
    reset()

    await assert('a warp stamp moves the centre vertex by force × drag', () => {
      const grid = createLiquifyGrid(128, 128)
      expectEq([grid.cols, grid.rows], [129, 129], 'one vertex per pixel')
      const centre = 64 * grid.cols + 64
      applyStamp(grid, 'warp', { x: 64, y: 64, dx: 10, dy: -4 }, 20, 0.5)
      expectEq(
        [grid.positions[centre * 2]! - 64, grid.positions[centre * 2 + 1]! - 64],
        [5, -2],
        'centre offset',
      )
      const far = 10 * grid.cols + 10
      expectEq(grid.positions[far * 2], grid.identity[far * 2], 'outside the radius stays')
    })

    await assert('border vertices never move', () => {
      const grid = createLiquifyGrid(128, 96)
      for (let i = 0; i < 20; i++) {
        applyStamp(grid, 'bloat', { x: 2, y: 2, dx: 0, dy: 0 }, 400, 1)
        applyStamp(grid, 'twirl-cw', { x: 64, y: 48, dx: 0, dy: 0 }, 400, 1)
      }
      expectTrue(!isIdentity(grid), 'the interior moved')
      for (let i = 0; i < grid.pinned.length; i++) {
        if (!grid.pinned[i]) continue
        expectEq(
          [grid.positions[i * 2], grid.positions[i * 2 + 1]],
          [grid.identity[i * 2], grid.identity[i * 2 + 1]],
          `pinned vertex ${i}`,
        )
      }
    })

    await assert('restore and replay return to the pristine grid', () => {
      const grid = createLiquifyGrid(128, 96)
      const strokes: LiquifyStroke[] = [
        warpRight(64, 48, 12, 30),
        { mode: 'pucker', radius: 25, force: 0.8, stamps: [{ x: 40, y: 40, dx: 0, dy: 0 }] },
      ]
      replayStrokes(grid, strokes)
      expectTrue(!isIdentity(grid), 'the strokes moved the grid')
      replayStrokes(grid, [])
      expectTrue(isIdentity(grid), 'an empty replay is the pristine grid')
      replayStrokes(grid, strokes)
      for (let i = 0; i < 400; i++) {
        applyStamp(grid, 'restore', { x: 64, y: 48, dx: 0, dy: 0 }, 2000, 1)
      }
      expectTrue(isIdentity(grid), 'restore over-applied is the pristine grid')
    })

    await assert('smooth lowers the roughness of a jagged field', () => {
      const grid = createLiquifyGrid(64, 64)
      for (let i = 0; i < grid.pinned.length; i++) {
        if (grid.pinned[i]) continue
        grid.positions[i * 2] = grid.identity[i * 2]! + (i % 2 === 0 ? 1 : -1)
      }
      const before = roughness(grid)
      applyStamp(grid, 'smooth', { x: 32, y: 32, dx: 0, dy: 0 }, 200, 1)
      const after = roughness(grid)
      expectTrue(after < before * 0.5, `roughness ${after} is not below half of ${before}`)
    })

    await assert(
      'a sprite-scope warp shifts content and mask in place; undo restores both exactly',
      async () => {
        const source = gradientSprite('sprite')
        doc.addSprite(source)
        const contentBefore = allPixels(source.content)
        const maskBefore = allPixels(source.mask)
        const transformBefore = { ...source.transform }
        const result = await dispatchAction({
          type: 'liquify',
          scope: { kind: 'sprite', spriteId: source.id },
          strokes: [warpRight(64, 48, 8, 30)],
        })
        expectEq(result.status, 'applied', 'applied')
        expectEq(doc.sprites.value.length, 1, 'no sprite added')
        const live = doc.sprites.value[0]!
        expectEq(live.id, source.id, 'same id')
        expectEq(live.transform, transformBefore, 'same rect')
        expectEq([live.content.width, live.content.height], [W, H], 'same raster size')
        // The centre now shows source pixels from about 8 px to the left.
        const red = rgbaAt(live.content, 64, 48)[0]!
        expectTrue(Math.abs(red - 112) <= 4, `red at the centre is ${red}, expected about 112`)
        // A mask pixel just right of the stripe edge now shows the opaque left half.
        expectEq(rgbaAt(live.mask, 66, 48)[3], 255, 'mask pulled across the edge')
        // Far from the brush, nothing changed.
        expectEq(
          rgbaAt(live.content, 4, 4),
          contentBefore.slice((4 * W + 4) * 4, (4 * W + 4) * 4 + 4),
          'far pixel',
        )

        expectEq(stack.stack.value.undoable.length, 1, 'one command')
        await dispatchAction({ type: 'history-undo' })
        const restored = doc.sprites.value[0]!
        expectEq(allPixels(restored.content), contentBefore, 'content byte-identical')
        expectEq(allPixels(restored.mask), maskBefore, 'mask byte-identical')
        reset()
      },
    )

    await assert('strokes that change nothing are rejected', async () => {
      const source = gradientSprite('noop')
      doc.addSprite(source)
      const result = await dispatchAction({
        type: 'liquify',
        scope: { kind: 'sprite', spriteId: source.id },
        strokes: [
          { mode: 'restore', radius: 20, force: 1, stamps: [{ x: 64, y: 48, dx: 0, dy: 0 }] },
        ],
      })
      expectEq(result.status, 'rejected', 'rejected')
      expectEq(stack.stack.value.undoable.length, 0, 'nothing committed')
      reset()
    })

    await assert('a rect-scope warp adds one sprite on top; undo removes it', async () => {
      const base = gradientSprite('base')
      doc.addSprite(base)
      const baseBefore = allPixels(base.composite)
      const rect = { x: 16, y: 16, width: 64, height: 48 }
      const result = await dispatchAction({
        type: 'liquify',
        scope: { kind: 'rect', rect },
        strokes: [warpRight(32, 24, 6, 16)],
      })
      expectEq(result.status, 'applied', 'applied')
      expectEq(doc.sprites.value.length, 2, 'one sprite added')
      expectEq(
        doc.sprites.value.some((o) => o.status.kind === 'frame'),
        false,
        'no frame left behind',
      )
      const created = doc.sprites.value.at(-1)!
      expectEq(created.id !== base.id, true, 'the new sprite is on top')
      expectEq([...session.selectedSpriteIds.value], [created.id], 'the new sprite is selected')
      const { transform: t } = created
      expectEq(
        [t.x, t.y, t.scaleX * created.content.width, t.scaleY * created.content.height],
        [16, 16, 64, 48],
        'placed exactly over the rect',
      )
      expectEq(allPixels(doc.sprites.value[0]!.composite), baseBefore, 'base untouched')
      await dispatchAction({ type: 'history-undo' })
      expectEq(doc.sprites.value.length, 1, 'undo removes the new sprite')
      reset()
    })

    await assert(
      'a sprite session edits strokes off the command stack; Esc tears it down once',
      async () => {
        const source = gradientSprite('session')
        doc.addSprite(source)
        session.replaceSelection([source.id])
        prefs.liquifyMode.value = 'warp'
        session.setActiveTool('liquify')
        await nextTick()
        expectEq(liquify.state.value, 'editing', 'editing after activation')
        expectEq(liquify.targetId.value, source.id, 'the session holds the source')
        expectEq(liquify.view.value !== null, true, 'a transient view exists')

        const firstVersion = liquify.view.value!.version
        liquify.beginStroke({ x: 60, y: 48 }, false)
        liquify.moveStroke({ x: 70, y: 48 })
        liquify.endStroke()
        await frame()
        expectEq(liquify.cursor.value, 1, 'one stroke')
        expectTrue(liquify.view.value!.version > firstVersion, 'the view re-rendered')
        liquify.beginStroke({ x: 40, y: 30 }, false)
        liquify.moveStroke({ x: 40, y: 40 })
        liquify.endStroke()
        expectEq(liquify.cursor.value, 2, 'two strokes')
        liquify.undoStroke()
        expectEq(
          [liquify.cursor.value, liquify.canRedoStroke.value],
          [1, true],
          'undo drops a stroke',
        )
        liquify.redoStroke()
        expectEq(liquify.cursor.value, 2, 'redo brings it back')
        expectEq(stack.stack.value.undoable.length, 0, 'nothing on the command stack')
        expectEq(isAvailable({ type: 'history-undo' }), false, 'document undo gated off')
        expectEq(rgbaAt(source.content, 64, 48)[0], 128, 'the source is untouched')

        liquify.cancel()
        expectEq(liquify.state.value, 'idle', 'idle after cancel')
        expectEq(liquify.view.value, null, 'the view is gone')
        expectEq(session.activeTool.value, 'select', 'the tool returns to select')
        expectEq([...session.selectedSpriteIds.value], [source.id], 'the source is selected again')
        reset()
      },
    )

    await assert('applying a session commits one command and ends it', async () => {
      const source = gradientSprite('apply')
      doc.addSprite(source)
      session.replaceSelection([source.id])
      prefs.liquifyMode.value = 'warp'
      session.setActiveTool('liquify')
      await nextTick()
      liquify.beginStroke({ x: 56, y: 48 }, false)
      liquify.moveStroke({ x: 64, y: 48 })
      liquify.endStroke()
      const action = liquify.currentAction()
      expectTrue(action !== null, 'an action is ready')
      const result = await dispatchAction(action!)
      expectEq(result.status, 'applied', 'applied')
      expectEq(liquify.state.value, 'idle', 'the session ended')
      expectEq(session.activeTool.value, 'select', 'select tool')
      expectEq(stack.stack.value.undoable.length, 1, 'one command')
      expectEq([...session.selectedSpriteIds.value], [source.id], 'the sprite is selected')
      expectTrue(rgbaAt(doc.sprites.value[0]!.content, 64, 48)[0]! < 124, 'the content moved')
      reset()
    })

    await assert('strokes hold the session until Apply or Cancel', async () => {
      const source = gradientSprite('guard')
      doc.addSprite(source)
      session.replaceSelection([source.id])
      prefs.liquifyMode.value = 'warp'
      session.setActiveTool('liquify')
      await nextTick()

      const press = (key: string): void => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      }
      const unloadAsks = (): boolean =>
        !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      const paint = (): void => {
        liquify.beginStroke({ x: 60, y: 48 }, false)
        liquify.moveStroke({ x: 70, y: 48 })
        liquify.endStroke()
      }
      const hints = (): number =>
        useToastStore().messages.filter((t) => t.message.endsWith('Liquify first')).length

      expectEq(unloadAsks(), false, 'no strokes: the page may close')
      paint()
      const brushMode = prefs.lastBrushMode.value
      const documentId = doc.document.value.id
      for (const key of ['s', 's', 'x', 'v', 'g']) press(key)
      const button = document.querySelector<HTMLButtonElement>(
        '.floating-toolbox [aria-label="Select"]',
      )
      expectTrue(button !== null, 'the toolbox has a Select button')
      button!.click()
      await nextTick()
      expectEq(
        [session.activeTool.value, liquify.state.value, liquify.cursor.value],
        ['liquify', 'editing', 1],
        'tool keys and the toolbox leave the session alone',
      )
      expectEq(prefs.lastBrushMode.value, brushMode, 'the brush mode is unchanged')
      expectEq(hints(), 1, 'one hint, however many presses')
      const adopted = await dispatchAction({ type: 'project-new' })
      expectEq(adopted.status, 'rejected', 'a new project is refused')
      expectEq(doc.document.value.id, documentId, 'the document is kept')
      expectEq(unloadAsks(), true, 'the page asks before closing')

      press('Escape')
      await nextTick()
      expectEq(
        [session.activeTool.value, liquify.state.value],
        ['select', 'idle'],
        'Esc still cancels at once',
      )
      expectEq(unloadAsks(), false, 'nothing left to ask about')

      session.setActiveTool('liquify')
      await nextTick()
      paint()
      liquify.undoStroke()
      press('s')
      await nextTick()
      expectEq(
        [session.activeTool.value, liquify.state.value],
        ['select', 'idle'],
        'with every stroke undone the tool switches',
      )
      reset()
    })

    await assert('framing places the transient frame; Esc removes it', async () => {
      const base = gradientSprite('frame')
      doc.addSprite(base)
      session.clearSelection()
      session.setActiveTool('liquify')
      await nextTick()
      expectEq(liquify.state.value, 'framing', 'framing with nothing selected')
      liquify.startFrameDrag({ x: 10, y: 10 })
      liquify.updateFrameDrag({ x: 90, y: 70 })
      liquify.placeFrame()
      expectEq(liquify.state.value, 'editing', 'editing after the drag')
      const top = doc.sprites.value.at(-1)!
      expectEq(top.status.kind, 'frame', 'the frame is on top')
      expectEq(liquify.targetId.value, top.id, 'the frame is the target')
      liquify.cancel()
      expectEq(liquify.state.value, 'framing', 'back to framing')
      expectEq(doc.sprites.value.length, 1, 'the frame is gone')
      reset()
    })
  } finally {
    if (liquify.active.value) liquify.cancel()
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
    doc.groups.value.length = 0
    doc.groups.value.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    session.setActiveTool(toolSnapshot)
    prefs.liquifyMode.value = prefsSnapshot.mode
    prefs.liquifySizeRatio.value = prefsSnapshot.size
    prefs.liquifyForce.value = prefsSnapshot.force
    const u = stack.stack.value.undoable
    u.length = 0
    u.push(...undoableSnapshot)
    const r = stack.stack.value.redoable
    r.length = 0
    r.push(...redoableSnapshot)
  }

  for (const r of results)
    console.log(`[liquify] ${r.pass ? 'PASS' : 'FAIL'} ${r.name} — ${r.actual}`)
  return results
}
