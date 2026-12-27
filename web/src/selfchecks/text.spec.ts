// src/selfchecks/text.spec.ts
//
// Self-check for text boxes (@doc docs/frontend/text-boxes.md): the
// renderer (ink lands in the box in the text colour, line breaks and
// alignment move it, overflow is cropped without growing the raster), the
// text actions against the real stores (create, edit, undo/redo, no-op
// edit, rasterize with byte-identical pixels), the content gates (fill,
// content strokes and liquify reject a text box; mask strokes apply),
// duplicate keeping the record, flatten dropping it, the panel's text
// draft (one command per run, cancel restores), and the project-file round
// trip (record kept, pixels kept, invalid records decode as plain sprites).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CheckResult } from './sizes.spec'
import type { CanvasSprite, RasterSurface, SpriteId, SpriteText } from '@/types/canvas'
import { createRasterSurface } from '@/canvas/raster'
import { ensureFontLoaded } from '@/canvas/fonts'
import { defaultSpriteText, normalizeSpriteText, renderTextInto } from '@/canvas/text'
import { dispatchAction, isAvailable } from '@/application/actions'
import { rasterSurfacesEqual } from '@/tools/brush-stroke'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useTextDraft } from '@/composables/useTextDraft'
import { decode, encodeDocument } from '@/project/codec'
import { fromSerialized } from '@/project/fromSerialized'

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

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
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

/** Ink statistics of a raster: pixel count, bounding rows/columns, mean x, and the mean colour of opaque ink. */
function ink(surface: RasterSurface): {
  count: number
  top: number
  bottom: number
  left: number
  right: number
  meanX: number
  color: [number, number, number]
} {
  const { data } = surface.ctx.getImageData(0, 0, surface.width, surface.height)
  let count = 0
  let top = Infinity
  let bottom = -1
  let left = Infinity
  let right = -1
  let sumX = 0
  const sum = [0, 0, 0]
  let opaque = 0
  for (let y = 0; y < surface.height; y++) {
    for (let x = 0; x < surface.width; x++) {
      const i = (y * surface.width + x) * 4
      const alpha = data[i + 3]!
      if (alpha === 0) continue
      count++
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
      left = Math.min(left, x)
      right = Math.max(right, x)
      sumX += x
      if (alpha === 255) {
        opaque++
        sum[0]! += data[i]!
        sum[1]! += data[i + 1]!
        sum[2]! += data[i + 2]!
      }
    }
  }
  const mean = (value: number): number => (opaque === 0 ? 0 : Math.round(value / opaque))
  return {
    count,
    top,
    bottom,
    left,
    right,
    meanX: count === 0 ? 0 : sumX / count,
    color: [mean(sum[0]!), mean(sum[1]!), mean(sum[2]!)],
  }
}

function textOf(overrides: Partial<SpriteText>): SpriteText {
  return { ...defaultSpriteText(200, 100), color: '#ff0000', fontSize: 24, ...overrides }
}

async function rendered(width: number, height: number, text: SpriteText): Promise<RasterSurface> {
  await ensureFontLoaded(text)
  const surface = createRasterSurface(width, height)
  renderTextInto(surface, text)
  return surface
}

function liveSprite(id: SpriteId): CanvasSprite {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === id)
  if (!sprite) throw new Error(`sprite ${id} not found`)
  return sprite
}

export async function runTextSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- renderer ---------------------------------------------------------------

  await assert('rendered text lands inside the box in the text colour', async () => {
    const surface = await rendered(200, 100, textOf({ content: 'HH', fontSize: 40 }))
    const stats = ink(surface)
    expectTrue(stats.count > 100, `ink drawn (${stats.count} px)`)
    expectEq(stats.color, [255, 0, 0], 'opaque ink is the text colour')
    expectEq(
      [0, 199].map((x) => surface.ctx.getImageData(x, 0, 1, 1).data[3]),
      [0, 0],
      'top corners stay transparent',
    )
  })

  await assert('a line break adds a line below', async () => {
    const one = ink(await rendered(200, 200, textOf({ content: 'H' })))
    const two = ink(await rendered(200, 200, textOf({ content: 'H\nH' })))
    expectTrue(two.bottom - two.top > (one.bottom - one.top) * 1.8, 'two lines are twice as tall')
  })

  await assert('alignment moves the ink horizontally and vertically', async () => {
    const left = ink(await rendered(300, 200, textOf({ content: 'H', align: 'left' })))
    const right = ink(await rendered(300, 200, textOf({ content: 'H', align: 'right' })))
    expectTrue(left.left < 20 && right.right > 280, 'left hugs the left edge, right the right')
    const top = ink(await rendered(300, 200, textOf({ content: 'H', verticalAlign: 'top' })))
    const bottom = ink(await rendered(300, 200, textOf({ content: 'H', verticalAlign: 'bottom' })))
    expectTrue(top.top < 20 && bottom.bottom > 180, 'top hugs the top edge, bottom the bottom')
  })

  await assert('long text wraps at the box width and is cropped at its height', async () => {
    const text = textOf({
      content: 'word '.repeat(80),
      verticalAlign: 'top',
      align: 'left',
    })
    const surface = await rendered(120, 60, text)
    const stats = ink(surface)
    expectEq([surface.width, surface.height], [120, 60], 'raster size unchanged')
    expectTrue(stats.right <= 119, 'no ink past the right edge')
    expectTrue(stats.bottom >= 50, `ink reaches the cropped bottom (last ink row ${stats.bottom})`)
  })

  await assert('an over-long word breaks between characters', async () => {
    const surface = await rendered(
      60,
      200,
      textOf({ content: 'W'.repeat(20), align: 'left', verticalAlign: 'top' }),
    )
    const stats = ink(surface)
    expectTrue(stats.bottom - stats.top > 40, 'the word spans several lines')
  })

  await assert('untrusted text records are normalized', () => {
    expectEq(normalizeSpriteText({ fontId: 'inter' }), null, 'a record without content is null')
    const text = normalizeSpriteText({
      content: 'x',
      fontId: 'comic-sans',
      fontSize: 1e9,
      color: 'red',
      align: 'justify',
    })
    expectEq(
      text && [text.fontId, text.fontSize, text.color, text.align, text.verticalAlign],
      ['inter', 2048, '#ffffff', 'center', 'middle'],
      'unknown font, size, colour and alignment fall back',
    )
  })

  // -- actions against the live stores ------------------------------------------

  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const groups = doc.groups.value
    groups.length = 0
    groups.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    const undoable = stack.stack.value.undoable
    undoable.length = 0
    undoable.push(...undoableSnapshot)
    const redoable = stack.stack.value.redoable
    redoable.length = 0
    redoable.push(...redoableSnapshot)
  }

  async function createBox(text: Partial<SpriteText> = {}): Promise<SpriteId> {
    const result = await dispatchAction({
      type: 'text-create',
      x: 10,
      y: 20,
      width: 400,
      height: 200,
      text: { color: '#00ff00', ...text },
    })
    expectEq(result.status, 'applied', 'text-create applies')
    const id = result.status === 'applied' ? result.affectedSpriteIds?.[0] : undefined
    if (!id) throw new Error('text-create reported no sprite id')
    return id
  }

  try {
    await assert('text-create places a selected text box with rendered content', async () => {
      const id = await createBox({ content: 'Hello' })
      const sprite = liveSprite(id)
      expectEq(sprite.text?.content, 'Hello', 'record stored')
      expectEq(sprite.text?.color, '#00ff00', 'patch applied over the defaults')
      expectEq([...session.selectedSpriteIds.value], [id], 'new box selected')
      expectTrue(ink(sprite.composite).count > 0, 'composite shows the text')
      expectEq(
        Math.round(sprite.content.width * sprite.transform.scaleX),
        400,
        'raster maps onto the drawn world width',
      )
      expectEq(
        [sprite.content.width, sprite.content.height],
        [1448, 724],
        'about one megapixel at the drawn aspect',
      )
      expectEq(stack.stack.value.undoable.at(-1)?.kind, 'createTextSprite', 'one create command')
    })

    await assert(
      'text-edit re-renders at the same size; undo and redo are byte-exact',
      async () => {
        const id = await createBox({ content: 'A' })
        const before = liveSprite(id).content
        const result = await dispatchAction({
          type: 'text-edit',
          spriteId: id,
          text: { content: 'A\nB', bold: true },
        })
        expectEq(result.status, 'applied', 'edit applies')
        const edited = liveSprite(id)
        expectEq(edited.text?.content, 'A\nB', 'content changed')
        expectEq(edited.text?.bold, true, 'bold changed')
        expectEq(
          [edited.content.width, edited.content.height],
          [before.width, before.height],
          'raster size kept',
        )
        const after = edited.content
        expectTrue(!rasterSurfacesEqual(before, after), 'pixels changed')
        await dispatchAction({ type: 'history-undo' })
        expectEq(liveSprite(id).text?.content, 'A', 'undo restores the record')
        expectTrue(liveSprite(id).content === before, 'undo restores the exact surface')
        await dispatchAction({ type: 'history-redo' })
        expectEq(liveSprite(id).text?.content, 'A\nB', 'redo reapplies the record')
        expectTrue(liveSprite(id).content === after, 'redo restores the edited surface')
      },
    )

    await assert('an edit that changes nothing is a no-op', async () => {
      const id = await createBox({ content: 'Same' })
      const count = stack.stack.value.undoable.length
      const result = await dispatchAction({
        type: 'text-edit',
        spriteId: id,
        text: { content: 'Same' },
      })
      expectEq(result.status, 'no-op', 'no-op result')
      expectEq(stack.stack.value.undoable.length, count, 'no history entry')
    })

    await assert('rasterize keeps the pixels and drops the record; undo restores it', async () => {
      const id = await createBox({ content: 'Raster' })
      const content = liveSprite(id).content
      const snapshot = createRasterSurface(content.width, content.height)
      snapshot.ctx.drawImage(content.canvas, 0, 0)
      const result = await dispatchAction({ type: 'text-rasterize', spriteId: id })
      expectEq(result.status, 'applied', 'rasterize applies')
      expectEq(liveSprite(id).text, null, 'record dropped')
      expectTrue(rasterSurfacesEqual(liveSprite(id).content, snapshot), 'pixels byte-identical')
      expectEq(
        isAvailable({ type: 'sprite-fill', spriteId: id, color: '#000000' }),
        true,
        'a rasterized box takes fills',
      )
      await dispatchAction({ type: 'history-undo' })
      expectEq(liveSprite(id).text?.content, 'Raster', 'undo brings the text back')
    })

    await assert('content writers reject a text box; mask strokes apply', async () => {
      const id = await createBox()
      expectEq(
        (await dispatchAction({ type: 'sprite-fill', spriteId: id, color: '#000000' })).status,
        'rejected',
        'fill rejects',
      )
      const settings = { sizeRatio: 0.2, hardness: 1, opacity: 1 }
      const contentStroke = await dispatchAction({
        type: 'sprite-paint-stroke',
        target: { kind: 'sprite-content', spriteId: id, color: '#000000' },
        settings,
        points: [{ x: 20, y: 20 }],
      })
      expectEq(contentStroke.status, 'rejected', 'content stroke rejects')
      const maskStroke = await dispatchAction({
        type: 'sprite-paint-stroke',
        target: { kind: 'sprite-alpha', spriteId: id, mode: 'erase' },
        settings,
        points: [{ x: 20, y: 20 }],
      })
      expectEq(maskStroke.status, 'applied', 'mask stroke applies')
      expectEq(
        isAvailable({
          type: 'liquify',
          scope: { kind: 'sprite', spriteId: id },
          strokes: [
            { mode: 'bloat', radius: 10, force: 0.5, stamps: [{ x: 5, y: 5, dx: 0, dy: 0 }] },
          ],
        }),
        false,
        'liquify on the box is unavailable',
      )
      expectEq(
        isAvailable({ type: 'text-edit', spriteId: spritesSnapshot[0]!.id, text: {} }),
        spritesSnapshot[0]!.text !== null,
        'text-edit needs a text box',
      )
    })

    await assert('duplicate keeps the text record', async () => {
      const id = await createBox({ content: 'Twice' })
      const result = await dispatchAction({ type: 'sprite-duplicate', spriteIds: [id] })
      const copyId = result.status === 'applied' ? result.affectedSpriteIds?.[0] : undefined
      if (!copyId) throw new Error('duplicate reported no copy')
      expectEq(liveSprite(copyId).text?.content, 'Twice', 'copy is a text box')
    })

    await assert('flatten turns a text box into a plain sprite; undo restores it', async () => {
      const id = await createBox({ content: 'Flat' })
      const result = await dispatchAction({ type: 'sprite-flatten', spriteId: id })
      expectEq(result.status, 'applied', 'flatten applies')
      expectEq(liveSprite(id).text, null, 'record dropped')
      await dispatchAction({ type: 'history-undo' })
      expectEq(liveSprite(id).text?.content, 'Flat', 'undo restores the record')
    })

    await assert('a text draft previews live and commits as one command', async () => {
      const id = await createBox({ content: 'D' })
      const draft = useTextDraft()
      const count = stack.stack.value.undoable.length
      const base = liveSprite(id).text!
      await draft.preview(id, { ...base, content: 'Dr' })
      await draft.preview(id, { ...base, content: 'Dra' })
      expectEq(liveSprite(id).text?.content, 'Dra', 'preview writes the store')
      expectEq(stack.stack.value.undoable.length, count, 'no history while drafting')
      await draft.commit()
      expectEq(stack.stack.value.undoable.length, count + 1, 'one command for the run')
      await dispatchAction({ type: 'history-undo' })
      expectEq(liveSprite(id).text?.content, 'D', 'undo restores the pre-draft text')
      await draft.preview(id, { ...base, content: 'gone' })
      draft.cancel()
      expectEq(liveSprite(id).text?.content, 'D', 'cancel restores')
      expectEq(stack.stack.value.undoable.length, count, 'cancel leaves no history')
    })

    await assert('the project file keeps the record and the pixels', async () => {
      const id = await createBox({ content: 'Saved\nLine', italic: true, align: 'right' })
      const sprite = liveSprite(id)
      const blob = await encodeDocument(doc.document.value)
      const restored = fromSerialized(await decode(await blob.arrayBuffer()))
      const loaded = restored.sprites.find((o) => o.id === id)
      if (!loaded) throw new Error('text box missing after decode')
      expectEq(loaded.text, sprite.text, 'record round-trips')
      expectTrue(rasterSurfacesEqual(loaded.content, sprite.content), 'pixels round-trip')
      const plain = restored.sprites.find((o) => o.id === spritesSnapshot[0]?.id)
      if (plain && spritesSnapshot[0]!.text === null) {
        expectEq(plain.text, null, 'plain sprites stay plain')
      }
    })
  } finally {
    restore()
  }

  logResults('text', results)
  return results
}
