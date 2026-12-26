// canvas/imageLayers.ts
//
// An imported image as a sprite's two layers: the picture's colours at full
// opacity as the content, its alpha as the mask. The sprite shows the same
// picture (content × mask), and the mask holds the image's outline, so mask
// tools and the redraw modes that read the mask see it. Colours the file
// stores under transparent pixels stay in the content: revealing the mask
// there shows what the file holds.
//
// A 2D canvas keeps pixels with their colour multiplied by alpha, which
// erases the colour at alpha 0 and rounds it coarsely at low alpha. The
// decode therefore reads the file through an image bitmap that is not
// premultiplied and a WebGL2 texture, which returns the file's straight
// values. Without WebGL2, or for a source the bitmap decode rejects (SVG),
// the layers come from the 2D-canvas picture instead: its pixels as the
// content, an all-white mask. (@doc docs/frontend/clipboard.md#pasting)
//
// An image above the sprite size is scaled down on the way in.
// (@doc docs/backend/size-contract.md#sprite-size)

import { fitSpriteDims } from '@/backend/sizes'
import { downscaleStraight } from '@/canvas/downscale'
import { compositeThroughMask, createOpaqueMask, createRasterSurface } from '@/canvas/raster'
import type { RasterSurface } from '@/types/canvas'

/** Content and mask of an imported image, at the sprite's size. */
export interface ImageLayers {
  /** The colours, opaque wherever the decode was straight. */
  content: RasterSurface
  /** White, with the image's alpha (all white for an opaque image or the fallback). */
  mask: RasterSurface
  /** `content` drawn through `mask`: the picture as the sprite shows it. */
  composite: RasterSurface
}

/** The layers of an image whose transparency stays in its content: `picture` through a white mask. */
export function layersFromPicture(picture: RasterSurface): ImageLayers {
  const { width, height } = fitSpriteDims(picture.width, picture.height)
  const content = createRasterSurface(width, height)
  content.ctx.imageSmoothingQuality = 'high'
  content.ctx.drawImage(picture.canvas, 0, 0, width, height)
  content.markDirty()
  const mask = createOpaqueMask(width, height)
  return { content, mask, composite: compositeThroughMask(content, mask) }
}

/** Split straight RGBA into opaque colours and a white alpha mask. */
function layersFromStraight(rgba: Uint8Array, width: number, height: number): ImageLayers {
  const colours = new ImageData(width, height)
  const alphas = new ImageData(width, height)
  const c = colours.data
  const a = alphas.data
  for (let i = 0; i < rgba.length; i += 4) {
    c[i] = rgba[i] ?? 0
    c[i + 1] = rgba[i + 1] ?? 0
    c[i + 2] = rgba[i + 2] ?? 0
    c[i + 3] = 255
    a[i] = 255
    a[i + 1] = 255
    a[i + 2] = 255
    a[i + 3] = rgba[i + 3] ?? 0
  }
  const content = createRasterSurface(width, height)
  content.ctx.putImageData(colours, 0, 0)
  content.markDirty()
  const mask = createRasterSurface(width, height)
  mask.ctx.putImageData(alphas, 0, 0)
  mask.markDirty()
  return { content, mask, composite: compositeThroughMask(content, mask) }
}

/**
 * The bitmap's straight RGBA, top row first, read through a WebGL2
 * texture; null when WebGL2 is unavailable or cannot hold the image. The
 * bitmap's own options govern premultiplication and colour conversion (the
 * WebGL unpack flags do not apply to an image bitmap), and the texture's
 * first row is the image's top row, which `readPixels` returns first.
 */
function readStraightPixels(bitmap: ImageBitmap): Uint8Array | null {
  const { width, height } = bitmap
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false })
  if (!gl) return null
  const texture = gl.createTexture()
  const framebuffer = gl.createFramebuffer()
  try {
    const maxSide = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    if (width > maxSide || height > maxSide) return null
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null
    const pixels = new Uint8Array(width * height * 4)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    return gl.getError() === gl.NO_ERROR ? pixels : null
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.deleteFramebuffer(framebuffer)
    gl.deleteTexture(texture)
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}

/**
 * Decode `file` into straight layers; null when the straight decode is not
 * possible here (no WebGL2, a format the bitmap decode rejects, an image
 * larger than a texture). EXIF orientation is applied, as for an `<img>`.
 */
export async function decodeStraightLayers(file: Blob): Promise<ImageLayers | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, {
      premultiplyAlpha: 'none',
      imageOrientation: 'from-image',
    })
  } catch {
    return null
  }
  try {
    if (bitmap.width === 0 || bitmap.height === 0) return null
    const rgba = readStraightPixels(bitmap)
    if (!rgba) return null
    const { width, height } = fitSpriteDims(bitmap.width, bitmap.height)
    const fitted =
      width === bitmap.width && height === bitmap.height
        ? rgba
        : downscaleStraight(rgba, bitmap.width, bitmap.height, width, height)
    return layersFromStraight(fitted, width, height)
  } finally {
    bitmap.close()
  }
}
