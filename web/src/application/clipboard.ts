// application/clipboard.ts
//
// Copy, cut and paste through the system clipboard without any browser
// permission prompt (@doc docs/frontend/clipboard.md). A copy writes one
// plain PNG of the copied sprites to the system clipboard — the image
// other applications paste — and stores the sprites themselves, encoded
// with the project codec, in the clipboard cache next to the fingerprint
// of that PNG (exact size and a hash of its raw pixels). A paste reads the
// browser's native paste event: an image that matches the cached
// fingerprint restores the cached sprites in place, any other image is
// imported like a dropped file, and text without an image becomes a new
// text box.
//
// The clipboard write starts synchronously inside the copy key press: the
// browser allows a page to write to the clipboard only while it has focus
// and a fresh user gesture, and the PNG itself is handed over as a promise
// that settles after the render.

import type { CanvasSprite, Document, RasterSurface, SpriteId, Vector2 } from '@/types/canvas'
import { isPersistable } from '@/canvas/document'
import { createRasterSurface } from '@/canvas/raster'
import { renderClipboardImage } from '@/canvas/render'
import { cloneSprite, createTextSprite } from '@/canvas/sprite'
import { ensureFontLoaded } from '@/canvas/fonts'
import { applyTextPatch, defaultSpriteText, fittedTextRaster } from '@/canvas/text'
import { decode, encode } from '@/project/codec'
import { fromSerialized } from '@/project/fromSerialized'
import {
  clipboardCacheEntry,
  loadClipboardCache,
  saveClipboardCache,
  type ImageFingerprint,
} from '@/project/clipboardCache'
import { decodeImageFile, decodeImageLayers, importImageLayers } from '@/composables/useImageDrop'
import { createDeleteSpritesCommand } from '@/composables/useDeleteSpritesCommand'
import { createPasteFromClipboardCommand } from '@/composables/usePasteFromClipboardCommand'
import { createTextSpriteCommand } from '@/composables/useTextCommands'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useLiquify } from '@/composables/useLiquify'
import { useMagicMask } from '@/composables/useMagicMask'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { useCrop } from '@/composables/useCrop'
import { useTurn3d } from '@/composables/useTurn3d'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useViewport } from '@/composables/useViewport'
import { commitPreparedCommand } from './commit'

/** Font size of a pasted text box, in screen pixels. */
const PASTED_TEXT_FONT_SIZE = 64
/** Widest line of a pasted text box before it wraps, in raster pixels. */
const PASTED_TEXT_MAX_WIDTH = 1024
/** Tallest pasted text box, in raster pixels: with the width, one megapixel. */
const PASTED_TEXT_MAX_HEIGHT = 1024
/** A long text gets a smaller raster font down to this; lines past the box are then cut off. */
const PASTED_TEXT_MIN_FONT_SIZE = 12

/** What a paste did. */
export type PasteOutcome = 'sprites' | 'image' | 'text' | 'nothing'

/**
 * The cache write of the latest copy. A paste waits for it, so pasting
 * right after copying never compares against the previous copy.
 */
let pendingCacheWrite: Promise<void> = Promise.resolve()

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

/**
 * Exact size plus a 53-bit hash of the raw RGBA bytes as `getImageData`
 * returns them. Copy and paste read their pixels the same way, and the
 * clipboard round-trip keeps every pixel exact, so a copy's own image
 * hashes identically when it comes back.
 */
export function imageFingerprint(surface: RasterSurface): ImageFingerprint {
  const { data } = surface.ctx.getImageData(0, 0, surface.width, surface.height)
  const words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    h1 = Math.imul(h1 ^ word, 2654435761)
    h2 = Math.imul(h2 ^ word, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const hash = (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
  return { width: surface.width, height: surface.height, hash }
}

function sameFingerprint(a: ImageFingerprint, b: ImageFingerprint): boolean {
  return a.width === b.width && a.height === b.height && a.hash === b.hash
}

// ---------------------------------------------------------------------------
// Copy and cut
// ---------------------------------------------------------------------------

/** The named sprites a copy takes, in z-order: pending and transient sprites are skipped. */
function copyableSpriteIds(ids: readonly SpriteId[]): SpriteId[] {
  const wanted = new Set(ids)
  return useDocumentStore()
    .sprites.value.filter((sprite) => wanted.has(sprite.id) && isPersistable(sprite))
    .map((sprite) => sprite.id)
}

function pngOf(surface: RasterSurface): Promise<Blob> {
  return new Promise((resolve, reject) =>
    surface.canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the clipboard image'))),
      'image/png',
    ),
  )
}

/** Hand the PNG to the system clipboard; reports a failure as a toast. */
function writeSystemClipboard(png: Promise<Blob>): Promise<void> {
  const toast = useToastStore()
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    toast.push('This browser cannot write images to the clipboard', 'error')
    return Promise.resolve()
  }
  return navigator.clipboard
    .write([new ClipboardItem({ 'image/png': png })])
    .catch((error: unknown) => {
      toast.push(`Copy to the clipboard failed: ${String(error)}`, 'error')
    })
}

/** Encode the snapshot and store it with the fingerprint in the clipboard cache. */
async function writeClipboardCache(
  snapshot: Document,
  image: RasterSurface,
  fingerprint: ImageFingerprint,
): Promise<void> {
  try {
    const blob = await encode(snapshot, image)
    await saveClipboardCache(clipboardCacheEntry(fingerprint, blob))
  } catch (error) {
    useToastStore().push(`Could not keep the copied sprites: ${String(error)}`, 'error')
  }
}

/**
 * Copy the named sprites: the PNG goes to the system clipboard, the
 * sprites and the PNG's fingerprint to the clipboard cache. Pending
 * sprites are skipped with a toast. Returns the copied ids in z-order, or
 * null when nothing could be copied. The returned promise settles once
 * both writes are done.
 */
export function copySprites(ids: readonly SpriteId[]): {
  copiedIds: SpriteId[]
  written: Promise<void>
} | null {
  const copiedIds = copyableSpriteIds(ids)
  if (copiedIds.length < ids.length) {
    useToastStore().push("Pending sprites can't be copied", 'info')
  }
  if (copiedIds.length === 0) return null

  const doc = useDocumentStore().document.value
  const idSet = new Set(copiedIds)
  // Hidden sprites draw nothing; a copy of only hidden sprites writes one
  // transparent pixel, which still identifies the copy on paste.
  const image = renderClipboardImage(doc, idSet) ?? createRasterSurface(1, 1)
  const systemWrite = writeSystemClipboard(pngOf(image))

  // Snapshot now: later edits to the originals must not reach the cache.
  const snapshot: Document = {
    ...doc,
    sprites: doc.sprites.filter((sprite) => idSet.has(sprite.id)).map(cloneSprite),
    groups: [],
  }
  const cacheWrite = writeClipboardCache(snapshot, image, imageFingerprint(image))
  pendingCacheWrite = cacheWrite
  return { copiedIds, written: Promise.all([systemWrite, cacheWrite]).then(() => undefined) }
}

/**
 * Cut the named sprites: copy them, then delete the copied ones as one
 * undoable command. Returns the deleted ids, or null when nothing could
 * be copied.
 */
export function cutSprites(ids: readonly SpriteId[]): {
  deletedIds: SpriteId[]
  written: Promise<void>
} | null {
  const copied = copySprites(ids)
  if (!copied) return null
  const committed = commitPreparedCommand(createDeleteSpritesCommand(copied.copiedIds))
  return { deletedIds: committed?.deletedSpriteIds ?? [], written: copied.written }
}

// ---------------------------------------------------------------------------
// Paste
// ---------------------------------------------------------------------------

/** True while a session that owns the canvas (Magic Mask, 3D Turn, Liquify, Crop) runs. */
function sessionBlocksPaste(): boolean {
  return (
    useMagicMask().active.value ||
    useTurn3d().active.value ||
    useLiquify().active.value ||
    useCrop().active.value
  )
}

/** The world point at the center of the visible canvas. */
function viewportCenter(): Vector2 {
  const { viewport } = useViewport()
  const { panX, panY, zoom } = useDocumentStore().canvasSettings.value
  const safeZoom = zoom > 0 ? zoom : 1
  return { x: (viewport.width / 2 - panX) / safeZoom, y: (viewport.height / 2 - panY) / safeZoom }
}

/** Half the visible canvas, in world units — the box an external image is fitted into. */
function halfViewport(): Vector2 | undefined {
  const { viewport } = useViewport()
  const { zoom } = useDocumentStore().canvasSettings.value
  if (zoom <= 0) return undefined
  return { x: viewport.width / (2 * zoom), y: viewport.height / (2 * zoom) }
}

function imageFileOf(data: DataTransfer): File | null {
  const fromFiles = Array.from(data.files).find((file) => file.type.startsWith('image/'))
  if (fromFiles) return fromFiles
  for (const item of Array.from(data.items)) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) return file
  }
  return null
}

/**
 * Restore the cached copy when the pasted image is its own image, else
 * import the image. Returns what happened.
 */
async function pasteImage(file: File): Promise<PasteOutcome> {
  let raster: RasterSurface
  try {
    raster = await decodeImageFile(file)
  } catch (error) {
    useToastStore().push(
      error instanceof Error ? error.message : 'Could not decode the pasted image',
      'error',
    )
    return 'nothing'
  }

  const cached = await loadClipboardCache().catch(() => null)
  if (cached && sameFingerprint(cached.fingerprint, imageFingerprint(raster))) {
    try {
      const restored = fromSerialized(await decode(await cached.sprites.arrayBuffer()))
      const pasted: CanvasSprite[] = restored.sprites.map(cloneSprite)
      const selectionBefore = [...useSessionState().selectedSpriteIds.value]
      commitPreparedCommand(createPasteFromClipboardCommand(pasted, selectionBefore))
      return 'sprites'
    } catch (error) {
      useToastStore().push(`Could not restore the copied sprites: ${String(error)}`, 'error')
      // Fall through: the image itself still pastes.
    }
  }

  // The fingerprint reads the picture as a 2D canvas holds it, like the
  // copy that wrote it; the import decodes the file straight (colours
  // opaque, alpha into the mask).
  importImageLayers(await decodeImageLayers(file, raster), viewportCenter(), halfViewport())
  return 'image'
}

/** A new text box holding `content`, in the last Text panel style, centered in the view. */
async function pasteText(content: string): Promise<PasteOutcome> {
  let text = applyTextPatch(defaultSpriteText(1, 1), {
    ...useUiPrefs().lastTextStyle.value,
    content,
    fontSize: PASTED_TEXT_FONT_SIZE,
  })
  await ensureFontLoaded(text)
  // A text too long for the box gets a smaller raster font, so all of it
  // fits in a sprite of the usual size.
  while (
    text.fontSize > PASTED_TEXT_MIN_FONT_SIZE &&
    fittedTextRaster(text, PASTED_TEXT_MAX_WIDTH, Infinity).height > PASTED_TEXT_MAX_HEIGHT
  ) {
    const fontSize = Math.max(PASTED_TEXT_MIN_FONT_SIZE, Math.floor(text.fontSize * 0.9))
    text = applyTextPatch(text, { fontSize })
  }
  const raster = fittedTextRaster(text, PASTED_TEXT_MAX_WIDTH, PASTED_TEXT_MAX_HEIGHT)

  // The text shows at the pasted font size in screen pixels at the current
  // zoom, shrunk when the box would be wider than half the visible canvas.
  const { zoom } = useDocumentStore().canvasSettings.value
  const safeZoom = zoom > 0 ? zoom : 1
  let scale = PASTED_TEXT_FONT_SIZE / text.fontSize / safeZoom
  const half = halfViewport()
  if (half && half.x > 0) scale = Math.min(scale, half.x / raster.width)
  const center = viewportCenter()
  const sprite = createTextSprite(
    raster.width,
    raster.height,
    {
      x: center.x - (raster.width * scale) / 2,
      y: center.y - (raster.height * scale) / 2,
      scaleX: scale,
      scaleY: scale,
      rotation: 0,
    },
    text,
  )
  commitPreparedCommand(createTextSpriteCommand(sprite))
  return 'text'
}

/**
 * Paste what a native paste event carries: an image (the cached sprites
 * when it is the last copy's own image, otherwise the image itself), or
 * else non-blank text as a text box. Refused with a toast while a canvas
 * session runs.
 */
export async function pasteFromDataTransfer(data: DataTransfer): Promise<PasteOutcome> {
  if (sessionBlocksPaste()) {
    useToastStore().push('Finish the current session before pasting', 'info')
    return 'nothing'
  }
  // The event's data is only readable while the event is dispatched, so it
  // is read before the first await.
  const file = imageFileOf(data)
  const text = data.getData('text/plain')
  await pendingCacheWrite
  if (file) return pasteImage(file)
  const content = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
  if (content.trim() !== '') return pasteText(content)
  return 'nothing'
}
