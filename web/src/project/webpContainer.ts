// project/webpContainer.ts
//
// RIFF / WebP container primitives shared by the project-file codec
// (@doc docs/project-file-format.md): little-endian integer access, RIFF
// chunk framing with odd-length pad bytes, the extended-format VP8X header,
// and the round trip between a canvas and a minimal standalone WebP that the
// browser decodes natively (no wasm/WebP library).

import { createRasterSurface } from '@/canvas/raster'
import { type RasterSurface } from '@/types/canvas'

const RIFF_CHUNK_HEADER_BYTES = 8
const VP8X_PAYLOAD_BYTES = 10
const VP8X_FLAG_ALPHA = 0x10
/** The image-data sub-chunks a single still WebP frame consists of. */
const FRAME_CHUNK_TYPES = new Set(['ALPH', 'VP8 ', 'VP8L'])

export interface RiffChunk {
  fourCC: string
  payload: Uint8Array
}

export function readU32le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  )
}

export function writeU32le(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
  bytes[offset + 3] = (value >>> 24) & 0xff
}

export function readU24le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16)
}

function writeU24le(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
}

export function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0)
  return out
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i)
}

export function readChunks(bytes: Uint8Array, offset: number, end: number): RiffChunk[] {
  const chunks: RiffChunk[] = []
  let pos = offset
  while (pos + RIFF_CHUNK_HEADER_BYTES <= end) {
    const fourCC = readAscii(bytes, pos, 4)
    const size = readU32le(bytes, pos + 4)
    const payloadStart = pos + RIFF_CHUNK_HEADER_BYTES
    if (payloadStart + size > end) {
      throw new Error(`truncated RIFF chunk "${fourCC}" (size ${size} overruns boundary ${end})`)
    }
    chunks.push({ fourCC, payload: bytes.subarray(payloadStart, payloadStart + size) })
    pos = payloadStart + size + (size & 1)
  }
  if (pos !== end)
    throw new Error(`RIFF chunk area misaligned (stopped at ${pos}, expected ${end})`)
  return chunks
}

function chunksByteLength(chunks: RiffChunk[]): number {
  return chunks.reduce(
    (n, chunk) => n + RIFF_CHUNK_HEADER_BYTES + chunk.payload.length + (chunk.payload.length & 1),
    0,
  )
}

function writeChunks(out: Uint8Array, chunks: RiffChunk[], offset: number): number {
  let pos = offset
  for (const chunk of chunks) {
    writeAscii(out, pos, chunk.fourCC)
    writeU32le(out, pos + 4, chunk.payload.length)
    out.set(chunk.payload, pos + RIFF_CHUNK_HEADER_BYTES)
    pos += RIFF_CHUNK_HEADER_BYTES + chunk.payload.length
    if (chunk.payload.length & 1) out[pos++] = 0
  }
  return pos
}

export function buildRiff(form: string, chunks: RiffChunk[]): Uint8Array<ArrayBuffer> {
  const body = 4 + chunksByteLength(chunks)
  const out = new Uint8Array(8 + body)
  writeAscii(out, 0, 'RIFF')
  writeU32le(out, 4, body)
  writeAscii(out, 8, form)
  writeChunks(out, chunks, 12)
  return out
}

/** Validate the 12-byte RIFF header; returns the chunk area `[start, end)`. */
export function parseRiff(
  bytes: Uint8Array,
  form: string,
): { chunksStart: number; chunksEnd: number } {
  if (bytes.length < 12) throw new Error(`RIFF buffer too short (${bytes.length} bytes)`)
  if (readAscii(bytes, 0, 4) !== 'RIFF') throw new Error('missing RIFF header')
  if (readAscii(bytes, 8, 4) !== form) throw new Error(`expected RIFF form "${form}"`)
  const size = readU32le(bytes, 4)
  const end = 8 + size
  if (end > bytes.length) throw new Error(`RIFF size ${size} exceeds buffer length ${bytes.length}`)
  return { chunksStart: 12, chunksEnd: end }
}

/** Extended-format header of a still image (never animated). */
export function buildVp8xChunk(width: number, height: number, alpha: boolean): RiffChunk {
  const payload = new Uint8Array(VP8X_PAYLOAD_BYTES)
  payload[0] = alpha ? VP8X_FLAG_ALPHA : 0
  writeU24le(payload, 4, width - 1)
  writeU24le(payload, 7, height - 1)
  return { fourCC: 'VP8X', payload }
}

/**
 * A minimal standalone still WebP around one frame's image-data sub-chunks:
 * the simple format when there is no `ALPH`, otherwise a `VP8X` header
 * carrying the alpha flag and the frame size.
 */
export function wrapFrameInRiff(
  subChunks: RiffChunk[],
  width: number,
  height: number,
): Uint8Array<ArrayBuffer> {
  const hasAlpha = subChunks.some((chunk) => chunk.fourCC === 'ALPH')
  const riffChunks = hasAlpha ? [buildVp8xChunk(width, height, true), ...subChunks] : subChunks
  return buildRiff('WEBP', riffChunks)
}

async function toWebpBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(
            new Error(
              `canvas.toBlob returned null for a ${canvas.width}×${canvas.height} canvas (zero-sized or past the browser's canvas limits)`,
            ),
          )
        } else if (blob.type !== 'image/webp') {
          reject(
            new Error(
              `WebP encoding unavailable in this browser; canvas.toBlob produced "${blob.type}"`,
            ),
          )
        } else {
          resolve(blob)
        }
      },
      'image/webp',
      1,
    )
  })
}

/**
 * Encode a canvas at quality 1 and keep only its image-data sub-chunks
 * (`ALPH` / `VP8 ` / `VP8L`): the browser's ICCP/EXIF/XMP and its own
 * `VP8X` are dropped so the caller controls the container around them.
 */
export async function canvasFrameChunks(canvas: HTMLCanvasElement): Promise<RiffChunk[]> {
  const blob = await toWebpBlob(canvas)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const { chunksStart, chunksEnd } = parseRiff(bytes, 'WEBP')
  const all = readChunks(bytes, chunksStart, chunksEnd)
  const subChunks = all.filter((chunk) => FRAME_CHUNK_TYPES.has(chunk.fourCC))
  if (subChunks.length === 0) {
    throw new Error(
      `unexpected single-frame WebP layout (chunks: ${all.map((c) => c.fourCC).join(', ')})`,
    )
  }
  const size = frameSize(subChunks)
  if (!size || size.width !== canvas.width || size.height !== canvas.height) {
    throw new Error(
      `WebP encoding of a ${canvas.width}×${canvas.height} canvas produced a ${size ? `${size.width}×${size.height}` : 'unreadable'} image (WebP allows at most ${WEBP_MAX_SIDE} pixels on a side)`,
    )
  }
  return subChunks
}

/** The largest side a WebP image can have. */
const WEBP_MAX_SIDE = 16_383

/**
 * The pixel size a frame's bitstream declares: the `VP8L` header (14-bit
 * width and height minus one after the signature byte) or the `VP8 ` key
 * frame header (14-bit width and height after the start code).
 */
function frameSize(subChunks: RiffChunk[]): { width: number; height: number } | null {
  for (const chunk of subChunks) {
    const p = chunk.payload
    if (chunk.fourCC === 'VP8L' && p.length >= 5) {
      const bits = readU32le(p, 1)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk.fourCC === 'VP8 ' && p.length >= 10) {
      return {
        width: ((p[6] ?? 0) | ((p[7] ?? 0) << 8)) & 0x3fff,
        height: ((p[8] ?? 0) | ((p[9] ?? 0) << 8)) & 0x3fff,
      }
    }
  }
  return null
}

/** Decode a standalone WebP into a fresh raster surface at its native size. */
export async function decodeWebpSurface(webp: Uint8Array): Promise<RasterSurface> {
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(webp)], { type: 'image/webp' }))
  try {
    const surface = createRasterSurface(bitmap.width, bitmap.height)
    surface.ctx.drawImage(bitmap, 0, 0)
    surface.markDirty()
    return surface
  } finally {
    bitmap.close()
  }
}
