// src/selfchecks/image-import.spec.ts
//
// Dev-only self-check for dropped-image import (useImageDrop).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It drives the real public entry point `importImageFile` against the real
// stores (document, command stack, session state) with a tiny PNG file
// built in-page. It snapshot-and-restores everything it touches (sprite
// list, group records, selection, undo/redo stacks) and clears the live
// lists and stacks for the duration.
// Asserts: the imported sprite's native content/mask/composite dimensions,
// the centering transform (uniform fit scale, drop point as center), idle/
// visible/op-1/null-provenance/selected state, the composite carrying the
// imported pixels immediately after import (mask fully revealed), and the
// ImportImageCommand undo/redo round-trip (sprite removed and reinserted
// with the same id and byte-identical rasters). A PNG written byte by byte
// with colours under transparent and faint pixels checks the straight
// decode: the colours arrive opaque in the content and exact, the alpha in
// the mask, rows in order, and the composite shows the picture. A picture
// above one megapixel arrives scaled down, covering the same canvas area,
// and the downscale keeps hidden colours out of a cut-out's edge.

import { downscaleStraight } from '@/canvas/downscale'
import { cloneRasterSurface, createRasterSurface } from '@/canvas/raster'
import type { RasterSurface } from '@/types/canvas'
import { importImageFile } from '@/composables/useImageDrop'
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

function pixelAt(surface: RasterSurface, x: number, y: number): number[] {
  return [...surface.ctx.getImageData(x, y, 1, 1).data]
}

function expectPixel(
  surface: RasterSurface,
  x: number,
  y: number,
  expected: number[],
  label: string,
): void {
  const actual = pixelAt(surface, x, y)
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${label}: actual ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
    )
  }
}

/** Dimension + full-pixel-buffer equality, byte for byte. */
function pixelsEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `${label}: dimensions differ (${a.width}x${a.height} vs ${b.width}x${b.height})`,
    )
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('canvas.toBlob produced no blob'))
    }, 'image/png')
  })
}

/** CRC-32 (PNG chunk checksum). */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function u32(value: number): number[] {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}

function pngChunk(type: string, data: Uint8Array): number[] {
  const typed = new Uint8Array([...[...type].map((c) => c.charCodeAt(0)), ...data])
  return [...u32(data.length), ...typed, ...u32(crc32(typed))]
}

/**
 * An 8-bit RGBA PNG of `rows` (straight, non-premultiplied pixels), written
 * byte by byte: a canvas would premultiply and lose the hidden colours.
 */
async function straightPng(rows: number[][][]): Promise<Blob> {
  const height = rows.length
  const width = rows[0]?.length ?? 0
  const raw = new Uint8Array(rows.flatMap((row) => [0, ...row.flat()]))
  const zlib = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer(),
  )
  const header = new Uint8Array([...u32(width), ...u32(height), 8, 6, 0, 0, 0])
  const bytes = new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...pngChunk('IHDR', header),
    ...pngChunk('IDAT', zlib),
    ...pngChunk('IEND', new Uint8Array()),
  ])
  return new Blob([bytes], { type: 'image/png' })
}

export async function runImageImportSelfCheck(): Promise<CheckResult[]> {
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

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    // stack.clear() replaces the stack object, so re-read the live arrays
    // at restoration time instead of writing through stale references.
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
    const groups = doc.groups.value
    groups.length = 0
    groups.push(
      ...groupsSnapshot.map((group) => ({
        ...group,
        spriteIds: [...group.spriteIds],
      })),
    )
    session.replaceSelection(selectionSnapshot)
  }

  try {
    // Isolate: only what this test creates is in the document, and the
    // stacks are empty so undo/redo indices are predictable.
    doc.sprites.value.length = 0
    doc.groups.value.length = 0
    stack.clear()
    session.replaceSelection([])

    await assert(
      'image import: composited triplet, centering transform, undo/redo round-trip',
      async () => {
        // A 2×1 PNG with two distinct opaque pixels.
        const source = createRasterSurface(2, 1)
        source.ctx.fillStyle = 'rgb(255, 0, 0)'
        source.ctx.fillRect(0, 0, 1, 1)
        source.ctx.fillStyle = 'rgb(0, 0, 255)'
        source.ctx.fillRect(1, 0, 1, 1)
        const blob = await canvasToBlob(source.canvas)
        const file = new File([blob], 'import-fixture.png', { type: 'image/png' })

        // fitWithin 4×4 → scale = min(4/2, 4/1) = 2, centered on (40, 50).
        const id = await importImageFile(file, { x: 40, y: 50 }, { x: 4, y: 4 })
        if (id === null) throw new Error('importImageFile returned null for a decodable PNG')
        const sprite = doc.sprites.value.find((s) => s.id === id)
        if (!sprite) throw new Error('imported sprite not found in the document')

        expectEq(sprite.content.width, 2, 'content native width')
        expectEq(sprite.content.height, 1, 'content native height')
        expectEq(sprite.mask.width, 2, 'mask native width')
        expectEq(sprite.mask.height, 1, 'mask native height')
        expectEq(sprite.composite.width, 2, 'composite native width')
        expectEq(sprite.composite.height, 1, 'composite native height')
        expectEq(sprite.transform, { x: 38, y: 49, scaleX: 2, scaleY: 2, rotation: 0 }, 'transform')
        expectEq(sprite.status, { kind: 'idle' }, 'status idle')
        expectEq(sprite.visible, true, 'visible')
        expectEq(sprite.opacity, 1, 'opacity 1')
        expectEq(sprite.provenance, null, 'provenance null')
        expectEq([...session.selectedSpriteIds.value].map(String), [String(id)], 'sprite selected')

        expectPixel(sprite.content, 0, 0, [255, 0, 0, 255], 'content pixel 0 red')
        expectPixel(sprite.content, 1, 0, [0, 0, 255, 255], 'content pixel 1 blue')
        expectPixel(sprite.mask, 0, 0, [255, 255, 255, 255], 'mask pixel 0 opaque')
        expectPixel(sprite.mask, 1, 0, [255, 255, 255, 255], 'mask pixel 1 opaque')
        // The composite must carry the imported pixels immediately after
        // import — this fails while import skips the explicit recomposite.
        expectPixel(sprite.composite, 0, 0, [255, 0, 0, 255], 'composite pixel 0 red')
        expectPixel(sprite.composite, 1, 0, [0, 0, 255, 255], 'composite pixel 1 blue')

        const contentBefore = cloneRasterSurface(sprite.content)
        const maskBefore = cloneRasterSurface(sprite.mask)
        const compositeBefore = cloneRasterSurface(sprite.composite)

        stack.undo()
        expectEq(
          doc.sprites.value.some((s) => s.id === id),
          false,
          'undo removes the imported sprite',
        )

        stack.redo()
        const restored = doc.sprites.value.find((s) => s.id === id)
        if (!restored) throw new Error('redo did not reinsert the imported sprite')
        expectEq(String(restored.id), String(id), 'redo reinserts the same sprite id')
        pixelsEqual(restored.content, contentBefore, 'redo content byte-identical')
        pixelsEqual(restored.mask, maskBefore, 'redo mask byte-identical')
        pixelsEqual(restored.composite, compositeBefore, 'redo composite byte-identical')
      },
    )
    await assert(
      'image import: straight decode, colours opaque in the content, alpha in the mask',
      async () => {
        // Asymmetric 2×3 so a flipped or mirrored readback shows; hidden
        // colours under alpha 0 and a faint pixel the 2D canvas would round.
        const rows = [
          [
            [200, 50, 30, 0],
            [10, 220, 90, 10],
          ],
          [
            [40, 60, 250, 128],
            [255, 255, 0, 255],
          ],
          [
            [0, 0, 0, 255],
            [120, 130, 140, 0],
          ],
        ]
        const file = new File([await straightPng(rows)], 'straight.png', { type: 'image/png' })
        const id = await importImageFile(file, { x: 0, y: 0 })
        if (id === null) throw new Error('importImageFile returned null for a decodable PNG')
        const sprite = doc.sprites.value.find((s) => s.id === id)
        if (!sprite) throw new Error('imported sprite not found in the document')
        expectEq([sprite.content.width, sprite.content.height], [2, 3], 'native size')
        rows.forEach((row, y) =>
          row.forEach(([r, g, b, a], x) => {
            const at = `(${x}, ${y})`
            expectPixel(sprite.content, x, y, [r!, g!, b!, 255], `content ${at} exact and opaque`)
            expectEq(pixelAt(sprite.mask, x, y)[3], a, `mask alpha ${at}`)
            const shown = pixelAt(sprite.composite, x, y)
            expectEq(shown[3], a, `composite alpha ${at}`)
            // The composite is held premultiplied: its colour is exact only
            // up to the rounding of colour × alpha.
            const tolerance = a! === 0 ? 0 : Math.ceil(255 / a!) + 1
            for (let k = 0; k < 3; k++) {
              const expected = a! === 0 ? 0 : [r!, g!, b!][k]!
              if (Math.abs((shown[k] ?? 0) - expected) > tolerance) {
                throw new Error(`composite ${at} channel ${k}: ${shown[k]} vs ${expected}`)
              }
            }
          }),
        )
      },
    )
    await assert('image import: a large picture is scaled down to about 1 MP', async () => {
      // Left half red, right half blue, the bottom half transparent.
      const source = createRasterSurface(2400, 1600)
      source.ctx.fillStyle = 'rgb(255, 0, 0)'
      source.ctx.fillRect(0, 0, 1200, 800)
      source.ctx.fillStyle = 'rgb(0, 0, 255)'
      source.ctx.fillRect(1200, 0, 1200, 800)
      const file = new File([await canvasToBlob(source.canvas)], 'large.png', { type: 'image/png' })
      const id = await importImageFile(file, { x: 0, y: 0 }, { x: 600, y: 600 })
      const sprite = doc.sprites.value.find((s) => s.id === id)
      if (!sprite) throw new Error('imported sprite not found in the document')
      const { width, height } = sprite.content
      expectEq([width, height], [1254, 836], 'content size')
      expectEq([sprite.mask.width, sprite.mask.height], [width, height], 'mask size')
      expectEq([sprite.composite.width, sprite.composite.height], [width, height], 'composite size')
      expectEq(Math.round(width * sprite.transform.scaleX), 600, 'width on the canvas')
      expectEq(Math.round(height * sprite.transform.scaleY), 400, 'height on the canvas')
      expectPixel(sprite.composite, 10, 10, [255, 0, 0, 255], 'top left')
      expectPixel(sprite.composite, width - 10, 10, [0, 0, 255, 255], 'top right')
      expectEq(pixelAt(sprite.mask, 10, height - 10)[3], 0, 'bottom stays transparent')
    })
    await assert('downscale: alpha-weighted colours, exact averages, uneven ratios', () => {
      // White next to hidden black: the soft edge stays white.
      const edge = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 0])
      expectEq([...downscaleStraight(edge, 2, 1, 1, 1)], [255, 255, 255, 128], 'edge')
      // Only hidden colours: their average survives under the mask.
      const hidden = new Uint8Array([100, 0, 0, 0, 200, 0, 0, 0])
      expectEq([...downscaleStraight(hidden, 2, 1, 1, 1)], [150, 0, 0, 0], 'hidden')
      // 3 → 2 columns: each output covers one and a half source pixels.
      const ramp = new Uint8Array([0, 0, 0, 255, 90, 0, 0, 255, 180, 0, 0, 255])
      expectEq([...downscaleStraight(ramp, 3, 1, 2, 1)], [30, 0, 0, 255, 150, 0, 0, 255], 'uneven')
      const flat = new Uint8Array(97 * 61 * 4).fill(200)
      expectEq(
        downscaleStraight(flat, 97, 61, 40, 23).every((v) => v === 200),
        true,
        'a flat picture stays flat',
      )
    })
  } finally {
    restore()
  }

  logResults('image-import', results)
  return results
}
