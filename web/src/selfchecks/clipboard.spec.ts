// src/selfchecks/clipboard.spec.ts
//
// Dev-only self-check for copy, cut and paste (application/clipboard.ts,
// @doc docs/frontend/clipboard.md).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// The system clipboard is replaced by a recorder for the duration: the
// runner's fresh browser profile would answer a scripted clipboard write
// with a permission prompt, and a real user's ⌘C never does. The recorded
// PNG is pasted back through a constructed DataTransfer, the shape the
// browser's paste event delivers. The real macOS round-trip (pixels exact,
// file bytes re-encoded, custom formats invisible) is not repeated here.
//
// Asserts: a copied sprite with an edited mask, effects, a name and a text
// record pastes back with a fresh id and the same rasters, metadata and
// transform (content within the project format's colour tolerance, mask
// byte-exact), selected, as one undoable command; cut deletes and a paste
// restores; a different image of the same size imports as an image; text
// without an image becomes a text box; the cache entry is readable from
// IndexedDB with the PNG's fingerprint.

import { createRasterSurface, compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet, createTextSprite } from '@/canvas/sprite'
import { defaultSpriteText } from '@/canvas/text'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'
import { randomUuid } from '@/lib/uuid'
import { dispatchAction } from '@/application/actions'
import { imageFingerprint, pasteFromDataTransfer } from '@/application/clipboard'
import { loadClipboardCache } from '@/project/clipboardCache'
import { decodeImageFile } from '@/composables/useImageDrop'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import type { CheckResult } from './flatten.spec'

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
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

/**
 * Pixel equality within the project format's own contract: alpha exact,
 * colour within `rgbTolerance` per channel (the cache stores sprites in
 * that format, so a paste is exactly as faithful as a save and reload).
 */
function pixelsEqual(a: RasterSurface, b: RasterSurface, label: string, rgbTolerance = 0): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${label}: dimensions ${a.width}x${a.height} vs ${b.width}x${b.height}`)
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    const tolerance = i % 4 === 3 ? 0 : rgbTolerance
    if (Math.abs(da[i]! - db[i]!) > tolerance) {
      throw new Error(`${label}: byte ${i} differs (${da[i]} vs ${db[i]})`)
    }
  }
}

/** A 40×30 sprite: a gradient with soft alpha, the right half of its mask erased, effects set. */
function makeEditedSprite(): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(40, 30)
  const gradient = triplet.content.ctx.createLinearGradient(0, 0, 40, 30)
  gradient.addColorStop(0, 'rgba(255, 80, 20, 1)')
  gradient.addColorStop(1, 'rgba(20, 120, 255, 0.4)')
  triplet.content.ctx.fillStyle = gradient
  triplet.content.ctx.fillRect(0, 0, 40, 30)
  triplet.mask.ctx.clearRect(20, 0, 20, 30)
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: randomUuid() as SpriteId,
    name: 'clip source',
    transform: { x: 100, y: 60, scaleX: 2, scaleY: 2, rotation: 15 },
    opacity: 0.8,
    effects: { exposure: 0.5, contrast: 1.2, saturation: 0.7, hue: 0, blur: 0 },
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

/** A DataTransfer shaped like the native paste event's. */
function pasteData(parts: { image?: Blob; text?: string }): DataTransfer {
  const data = new DataTransfer()
  if (parts.image) data.items.add(new File([parts.image], 'image.png', { type: 'image/png' }))
  if (parts.text !== undefined) data.setData('text/plain', parts.text)
  return data
}

export async function runClipboardSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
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

  // The recorder standing in for the system clipboard.
  const recorded: Blob[] = []
  const clipboard = navigator.clipboard as Clipboard & { write: Clipboard['write'] }
  const hadOwnWrite = Object.prototype.hasOwnProperty.call(clipboard, 'write')
  const ownWrite = clipboard.write
  clipboard.write = async (items: ClipboardItems) => {
    for (const item of items) recorded.push(await item.getType('image/png'))
  }

  function restore(): void {
    if (hadOwnWrite) clipboard.write = ownWrite
    else delete (clipboard as { write?: unknown }).write
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
    const groups = doc.groups.value
    groups.length = 0
    groups.push(...groupsSnapshot.map((group) => ({ ...group, spriteIds: [...group.spriteIds] })))
    session.replaceSelection(selectionSnapshot)
  }

  try {
    doc.sprites.value.length = 0
    doc.groups.value.length = 0
    stack.clear()
    session.replaceSelection([])

    await assert('copy then paste restores the full sprite in place', async () => {
      const source = makeEditedSprite()
      doc.addSprite(source)
      session.replaceSelection([source.id])

      const result = await dispatchAction({ type: 'sprites-copy', spriteIds: [source.id] })
      expectEq(result.status, 'applied', 'copy result')
      const png = recorded.at(-1)
      if (!png) throw new Error('copy wrote no image to the clipboard')
      expectEq(stack.stack.value.undoable.length, 0, 'copy adds no history entry')

      const cached = await loadClipboardCache()
      if (!cached) throw new Error('no clipboard cache entry in IndexedDB')
      const written = imageFingerprint(await decodeImageFile(new File([png], 'p.png')))
      expectEq(cached.fingerprint, written, 'cache fingerprint is the written image')

      // Edit the original after copying: the paste must not see it.
      source.mask.ctx.clearRect(0, 0, 40, 30)

      const outcome = await pasteFromDataTransfer(pasteData({ image: png, text: 'ignored' }))
      expectEq(outcome, 'sprites', 'paste outcome')
      const pasted = doc.sprites.value.at(-1)
      if (!pasted || pasted.id === source.id) throw new Error('no new sprite on top of the stack')
      expectEq(pasted.name, 'clip source', 'name')
      expectEq(pasted.transform, source.transform, 'transform in place')
      expectEq(pasted.opacity, 0.8, 'opacity')
      expectEq(pasted.effects, source.effects, 'effects stay settings')
      expectEq([...session.selectedSpriteIds.value], [pasted.id], 'pasted sprite selected')
      const reference = makeEditedSprite()
      pixelsEqual(pasted.content, reference.content, 'content', 3)
      pixelsEqual(pasted.mask, reference.mask, 'mask from the copy, not the later edit')

      stack.undo()
      expectEq(
        doc.sprites.value.some((s) => s.id === pasted.id),
        false,
        'undo removes the paste',
      )
      expectEq([...session.selectedSpriteIds.value], [source.id], 'undo restores the selection')
      stack.redo()
      expectEq(doc.sprites.value.at(-1)?.id, pasted.id, 'redo re-inserts the paste')
    })

    await assert('a text box copies and pastes as an editable text box', async () => {
      const text = { ...defaultSpriteText(200, 80), content: 'Copy me' }
      const box = createTextSprite(200, 80, { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }, text)
      doc.addSprite(box)
      await dispatchAction({ type: 'sprites-copy', spriteIds: [box.id] })
      const outcome = await pasteFromDataTransfer(pasteData({ image: recorded.at(-1)! }))
      expectEq(outcome, 'sprites', 'paste outcome')
      expectEq(doc.sprites.value.at(-1)?.text, text, 'text record kept')
    })

    await assert('cut deletes, paste brings the sprite back', async () => {
      const source = makeEditedSprite()
      doc.addSprite(source)
      const result = await dispatchAction({ type: 'sprites-cut', spriteIds: [source.id] })
      expectEq(result.status, 'applied', 'cut result')
      expectEq(
        doc.sprites.value.some((s) => s.id === source.id),
        false,
        'cut deletes',
      )
      const outcome = await pasteFromDataTransfer(pasteData({ image: recorded.at(-1)! }))
      expectEq(outcome, 'sprites', 'paste outcome')
      expectEq(doc.sprites.value.at(-1)?.name, 'clip source', 'restored sprite')
    })

    await assert('another image of the same size imports as an image', async () => {
      const cached = await loadClipboardCache()
      if (!cached) throw new Error('no cache entry')
      const other = createRasterSurface(cached.fingerprint.width, cached.fingerprint.height)
      other.ctx.fillStyle = 'rgb(10, 200, 30)'
      other.ctx.fillRect(0, 0, other.width, other.height)
      const blob = await new Promise<Blob>((resolve, reject) =>
        other.canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no blob'))), 'image/png'),
      )
      const before = doc.sprites.value.length
      const outcome = await pasteFromDataTransfer(pasteData({ image: blob }))
      expectEq(outcome, 'image', 'paste outcome')
      const imported = doc.sprites.value.at(-1)
      expectEq(doc.sprites.value.length, before + 1, 'one sprite added')
      expectEq(imported?.name ?? null, null, 'imported, not restored')
      expectEq(imported?.content.width, other.width, 'native width')
    })

    await assert('text without an image becomes a text box', async () => {
      const outcome = await pasteFromDataTransfer(pasteData({ text: 'Hello\r\nsecond line' }))
      expectEq(outcome, 'text', 'paste outcome')
      const box = doc.sprites.value.at(-1)
      expectEq(box?.text?.content, 'Hello\nsecond line', 'text content, line breaks normalized')
      expectEq(box?.text?.fontSize, 64, 'font size')
      expectEq([...session.selectedSpriteIds.value], box ? [box.id] : [], 'text box selected')
    })

    await assert('a long text fits in a box of about 1 MP, none of it cut off', async () => {
      const text = Array.from({ length: 40 }, (_, i) => `line ${i} of a long pasted text`).join(
        '\n',
      )
      expectEq(await pasteFromDataTransfer(pasteData({ text })), 'text', 'paste outcome')
      const box = doc.sprites.value.at(-1)
      if (!box?.text) throw new Error('no text box')
      const { width, height } = box.content
      expectEq(width <= 1024 && height <= 1024, true, `box size ${width}×${height}`)
      expectEq(box.text.fontSize < 64, true, 'smaller raster font')
      expectEq(height >= 40 * box.text.fontSize * 1.2, true, 'every line fits')
    })

    await assert('blank text pastes nothing', async () => {
      const before = doc.sprites.value.length
      expectEq(await pasteFromDataTransfer(pasteData({ text: '  \n ' })), 'nothing', 'outcome')
      expectEq(doc.sprites.value.length, before, 'no sprite added')
    })
  } finally {
    restore()
  }

  return results
}
