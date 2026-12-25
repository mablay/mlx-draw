// composables/useImageDrop.ts
//
// Importing an image file dropped onto the canvas. Decodes the dropped file
// at its native resolution into a sprite's content and mask (the colours
// opaque, the image's alpha as the mask; canvas/imageLayers), builds a
// CanvasSprite whose
// transform centers the image on the drop point (optionally scaled to fit
// half the viewport, aspect preserved), and commits an
// ImportImageCommand (useImportImageCommand) through the application
// prepared-command entry so the placement is a single undoable unit (undo
// removes the sprite, redo re-inserts it; the command's exec-time
// selection policy selects it). The decoded layers arrive composited, so
// the sprite enters the document fully composited. Provenance stays null —
// imported content is hand-authored, not generated
// (@doc docs/requirements.md#domain-model).
//
// A dropped file that is itself a MLX Draw project (RIFF WebP with a CDPJ
// metadata chunk, sniffed via codec.isProjectFile) is loaded as a project instead
// of imported as an image sprite — through the shared adoption path
// (src/application/adoption.ts), the same handler the palette's "Upload
// project…" and "New project" use: active-job refusal, stack clearing,
// and selection clearing centralized there.

import { createRasterSurface } from '@/canvas/raster'
import { decodeStraightLayers, layersFromPicture, type ImageLayers } from '@/canvas/imageLayers'
import { assembleSprite } from '@/canvas/sprite'
import { type SpriteId, type RasterSurface, type Vector2 } from '@/types/canvas'
import { isProjectFile } from '@/project/codec'
import { randomUuid } from '@/lib/uuid'
import { commitPreparedCommand } from '@/application/commit'
import { loadProjectFile } from '@/application/adoption'
import { useToastStore } from './useToastStore'
import { createImportImageCommand } from './useImportImageCommand'

/**
 * Decode via an object-URL <img> rather than createImageBitmap so SVG
 * sources (and other formats bitmap decoding rejects) still import, and so
 * EXIF orientation is applied by the browser before drawImage.
 */
function decodeImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error(`Could not decode image "${file.name}"`))
    }
    img.src = url
  })
}

/**
 * If `file` is a MLX Draw project webp (CDPJ chunk sniff), swap its
 * document in and return true. Ordinary images return false so the caller
 * falls through to image import. A generation in flight blocks the swap
 * (palette guard): the file falls through to image import in that case so
 * nothing is silently lost. A corrupt project file is reported and does
 * NOT fall through to image import — importing a project webp as a picture
 * is never what the user wants.
 */
async function importProjectFile(file: File): Promise<boolean> {
  const buffer = await file.arrayBuffer()
  if (!isProjectFile(buffer)) return false
  // The shared adoption path: active-job refusal, document swap, stack
  // clearing, selection clearing, and the failure toasts are centralized
  // there (the palette's upload uses the same handler).
  await loadProjectFile(file)
  return true
}

/** Draw the decoded image 1:1 into a new surface — native resolution. */
function rasterFromImage(img: HTMLImageElement): RasterSurface | null {
  const width = img.naturalWidth
  const height = img.naturalHeight
  if (width === 0 || height === 0) return null
  const raster = createRasterSurface(width, height)
  raster.ctx.drawImage(img, 0, 0)
  raster.markDirty()
  return raster
}

/**
 * Import one dropped image file as a new sprite centered on `center` (a
 * world-space point). `fitWithin` is an optional world-space box the sprite
 * is scaled to fit inside (aspect preserved) — the caller passes half the
 * viewport, already divided by zoom, so the dropped image spans half the
 * visible canvas at any zoom level. The raster always stays at native
 * resolution; only the transform scales. Returns the new sprite's id, or
 * null when the file could not be decoded (a toast explains the failure).
 *
 * Project files (CDPJ webp) short-circuit: the document is swapped in
 * wholesale instead of importing a sprite, and the return value is null
 * (nothing was created for the selection to track).
 */
export async function importImageFile(
  file: File,
  center: Vector2,
  fitWithin?: Vector2,
): Promise<SpriteId | null> {
  const toast = useToastStore()

  if (file.type === 'image/webp' || file.name.toLowerCase().endsWith('.webp')) {
    const project = await importProjectFile(file)
    if (project) return null
  }

  let layers: ImageLayers
  try {
    layers = await decodeImageLayers(file)
  } catch (error) {
    toast.push(error instanceof Error ? error.message : 'Could not decode dropped image', 'error')
    return null
  }
  return importImageLayers(layers, center, fitWithin)
}

/**
 * Decode an image file at its native resolution into a fresh surface: the
 * picture as a 2D canvas holds it (transparency in its alpha). Throws when
 * the file does not decode or has no pixels.
 */
export async function decodeImageFile(file: File): Promise<RasterSurface> {
  const decoded = rasterFromImage(await decodeImage(file))
  if (!decoded) throw new Error(`Image "${file.name}" has no pixels to import`)
  return decoded
}

/**
 * Decode an image file into the content and mask of an imported sprite:
 * straight where the browser allows it, else from the 2D-canvas picture
 * (`picture` when the caller already decoded it). Throws like
 * `decodeImageFile`.
 */
export async function decodeImageLayers(file: File, picture?: RasterSurface): Promise<ImageLayers> {
  const straight = await decodeStraightLayers(file)
  if (straight) return straight
  return layersFromPicture(picture ?? (await decodeImageFile(file)))
}

/**
 * Import decoded layers as a new sprite, placed and committed exactly like
 * a dropped file (see `importImageFile`). Returns the new sprite's id.
 */
export function importImageLayers(
  layers: ImageLayers,
  center: Vector2,
  fitWithin?: Vector2,
): SpriteId {
  const size = layers.content
  // Uniform scale from min-ratio fitting — the same ratio for both axes
  // preserves the aspect ratio. Degenerate boxes (unmeasured viewport)
  // fall back to native scale.
  let scale = 1
  if (fitWithin && fitWithin.x > 0 && fitWithin.y > 0) {
    scale = Math.min(fitWithin.x / size.width, fitWithin.y / size.height)
  }

  // The layers arrive composited, so the sprite enters the document showing
  // the imported picture.
  const sprite = assembleSprite(layers, {
    id: randomUuid() as SpriteId,
    name: null,
    // Transform x/y is the top-left (spread straight onto Konva config), so
    // center placement subtracts half the scaled size. Scale X/Y keep the
    // raster's native pixels intact — sizing happens via transform only.
    transform: {
      x: center.x - (size.width * scale) / 2,
      y: center.y - (size.height * scale) / 2,
      scaleX: scale,
      scaleY: scale,
      rotation: 0,
    },
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })

  commitPreparedCommand(createImportImageCommand(sprite))

  return sprite.id
}
