// project/codec.ts
//
// MLX Draw project-file codec — a still WebP with custom chunks, docs locked
// in @doc docs/project-file-format.md:
//
//   RIFF <size: u32 LE> WEBP
//     VP8X (no animation flag, canvas = cover size, alpha flag if needed)
//     [ALPH] VP8L | VP8   ← the cover: the only image any viewer shows
//     CDPF (content₀)     ← each CDPF payload is a standalone still WebP
//     CDPF (mask₀)
//     CDPF (content₁)
//     CDPF (mask₁)
//     ...
//     CDPJ <version: u8 = 4> <JSON (SerializedDocument + version), UTF-8>
//
// WebP readers skip unknown chunks, so viewers see only the cover — the
// PNG export's picture at about one megapixel. Frames come from
// `canvas.toBlob('image/webp', 1)`; this Chromium emits lossless VP8L at
// q100 (bit-exact round-trip incl. alpha), with VP8 + ALPH as the lossy
// fallback path — alpha is byte-exact either way. The composite is never
// stored — callers rebuild it from content × mask on load. JSON
// `sprites[i]` maps to CDPF chunks 2i (content) and 2i + 1 (mask), z-order =
// array order. `encodeDocument` assembles the artifact shared by autosave
// and "Save Project". Sprite effects are stored as values in the JSON, never
// baked into the CDPF rasters, so they stay editable after a reload. Files of
// a newer version are read as far as this version understands them
// (@doc docs/project-file-format.md#versions).

import { isPersistable } from '@/canvas/document'
import { flattenDocumentFitted } from '@/canvas/render'
import {
  type RiffChunk,
  buildRiff,
  buildVp8xChunk,
  canvasFrameChunks,
  decodeWebpSurface,
  parseRiff,
  readAscii,
  readChunks,
  readU32le,
  wrapFrameInRiff,
} from '@/project/webpContainer'
import {
  type CanvasSprite,
  type Document,
  type RasterSurface,
  type SerializedCanvasSprite,
  type SerializedDocument,
  type SpriteEffects,
} from '@/types/canvas'
import { EFFECT_KEYS, isNeutralEffect } from '@/canvas/effects'

/** FourCC of the metadata chunk: version byte + JSON. */
export const PROJECT_MAGIC = 'CDPJ'
/** FourCC of a sprite raster chunk: one standalone still WebP. */
export const SPRITE_CHUNK = 'CDPF'
/** Raised with every change to the format, additions included. */
export const PROJECT_FORMAT_VERSION = 5
/** The oldest version that can be opened. It never rises. */
const OLDEST_FORMAT_VERSION = 4
const META_HEADER_BYTES = 1

interface ProjectMeta extends SerializedDocument {
  version: number
}

export interface DecodedFramePair {
  content: RasterSurface
  mask: RasterSurface
}

export interface DecodedProject {
  meta: ProjectMeta
  triplets: DecodedFramePair[]
}

/** The sparse effects key: only non-neutral values, omitted when all are neutral. */
function serializeEffects(effects: SpriteEffects): Partial<SpriteEffects> | undefined {
  const sparse: Partial<SpriteEffects> = {}
  let any = false
  for (const key of EFFECT_KEYS) {
    if (isNeutralEffect(key, effects[key])) continue
    sparse[key] = effects[key]
    any = true
  }
  return any ? sparse : undefined
}

function serializeSprite(sprite: CanvasSprite): SerializedCanvasSprite {
  const effects = serializeEffects(sprite.effects)
  return {
    id: sprite.id,
    name: sprite.name,
    transform: { ...sprite.transform },
    opacity: sprite.opacity,
    ...(effects ? { effects } : {}),
    // Only text boxes carry the key; the rasters are stored as for any sprite.
    ...(sprite.text ? { text: { ...sprite.text } } : {}),
    visible: sprite.visible,
    provenance: sprite.provenance ? { ...sprite.provenance } : null,
  }
}

function serializeMeta(doc: Document, sprites: CanvasSprite[]): ProjectMeta {
  return {
    id: doc.id,
    name: doc.name,
    canvasSettings: { ...doc.canvasSettings },
    sprites: sprites.map(serializeSprite),
    // Copied out so the metadata can't alias live state; the invariant is
    // maintained by the store, nothing checked here.
    groups: doc.groups.map((group) => ({
      id: group.id,
      name: group.name,
      spriteIds: [...group.spriteIds],
      visible: group.visible,
      collapsed: group.collapsed,
    })),
    version: PROJECT_FORMAT_VERSION,
  }
}

async function spriteChunk(surface: RasterSurface): Promise<RiffChunk> {
  const subChunks = await canvasFrameChunks(surface.canvas)
  return {
    fourCC: SPRITE_CHUNK,
    payload: wrapFrameInRiff(subChunks, surface.width, surface.height),
  }
}

function metaChunk(meta: ProjectMeta): RiffChunk {
  const json = new TextEncoder().encode(JSON.stringify(meta))
  const payload = new Uint8Array(META_HEADER_BYTES + json.length)
  payload[0] = PROJECT_FORMAT_VERSION
  payload.set(json, META_HEADER_BYTES)
  return { fourCC: PROJECT_MAGIC, payload }
}

/**
 * Reports encoding progress: `done` of `total` persisted sprites encoded
 * (a sprite counts once both its content and its mask are). Called once
 * with zero done before anything is encoded, then after each sprite; the
 * cover is encoded before the first sprite and is not counted.
 */
export type EncodeProgress = (done: number, total: number) => void

export async function encode(
  doc: Document,
  cover: RasterSurface,
  onProgress?: EncodeProgress,
): Promise<Blob> {
  const sprites = doc.sprites.filter(isPersistable)
  const total = sprites.length
  let done = 0
  onProgress?.(0, total)

  const coverChunks = await canvasFrameChunks(cover.canvas)
  const coverHasAlpha = coverChunks.some(
    (chunk) => chunk.fourCC === 'ALPH' || chunk.fourCC === 'VP8L',
  )
  const spriteChunks: RiffChunk[] = []
  for (const sprite of sprites) {
    spriteChunks.push(await spriteChunk(sprite.content))
    spriteChunks.push(await spriteChunk(sprite.mask))
    onProgress?.(++done, total)
  }

  const riff = buildRiff('WEBP', [
    buildVp8xChunk(cover.width, cover.height, coverHasAlpha),
    ...coverChunks,
    ...spriteChunks,
    metaChunk(serializeMeta(doc, sprites)),
  ])
  return new Blob([riff], { type: 'image/webp' })
}

/** The metadata chunk's JSON, its version checked but nothing else. */
function parseMetaPayload(payload: Uint8Array): Partial<ProjectMeta> {
  if (payload.length < META_HEADER_BYTES) throw new Error('CDPJ chunk truncated')
  const version = payload[0] ?? 0
  if (version < OLDEST_FORMAT_VERSION) {
    throw new Error(`unsupported project format version ${version}`)
  }
  const meta: unknown = JSON.parse(new TextDecoder().decode(payload.subarray(META_HEADER_BYTES)))
  if (typeof meta !== 'object' || meta === null) {
    throw new Error('project metadata is not an object')
  }
  const record = meta as Partial<ProjectMeta>
  if (record.version !== version) {
    throw new Error(
      `project metadata version ${record.version} does not match its chunk version ${version}`,
    )
  }
  return record
}

/**
 * Walk the top-level chunk headers only (no payload copies) and return the
 * version byte of the CDPJ chunk, or null when there is none.
 */
function metaChunkVersion(bytes: Uint8Array): number | null {
  const { chunksStart, chunksEnd } = parseRiff(bytes, 'WEBP')
  let pos = chunksStart
  while (pos + 8 <= chunksEnd) {
    if (readAscii(bytes, pos, 4) === PROJECT_MAGIC) return bytes[pos + 8] ?? 0
    const size = readU32le(bytes, pos + 4)
    pos += 8 + size + (size & 1)
  }
  return null
}

/**
 * Cheap sniff (no full decode): does this buffer parse as a RIFF WebP that
 * carries MLX Draw project metadata? Returns false for ordinary images and
 * malformed data — callers fall back to image import.
 */
export function isProjectFile(buffer: ArrayBuffer): boolean {
  try {
    return metaChunkVersion(new Uint8Array(buffer)) !== null
  } catch {
    return false
  }
}

/** Was this project file written by a newer version of the app? */
export function isNewerProjectFile(buffer: ArrayBuffer): boolean {
  try {
    return (metaChunkVersion(new Uint8Array(buffer)) ?? 0) > PROJECT_FORMAT_VERSION
  } catch {
    return false
  }
}

/** Byte range of one top-level chunk's payload inside a blob. */
interface BlobChunkSpan {
  start: number
  size: number
}

/**
 * Walk a blob's top-level RIFF chunk headers with ranged reads (8 bytes a
 * chunk, never a payload) and return the span of the first `fourCC` chunk.
 * Throws on a header that is not a RIFF WebP, the way `parseRiff` does; the
 * walk itself is as lenient as `metaChunkVersion`, so both agree on every file.
 */
async function findBlobChunk(blob: Blob, fourCC: string): Promise<BlobChunkSpan | null> {
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  if (header.length < 12) throw new Error(`RIFF buffer too short (${header.length} bytes)`)
  if (readAscii(header, 0, 4) !== 'RIFF') throw new Error('missing RIFF header')
  if (readAscii(header, 8, 4) !== 'WEBP') throw new Error('expected RIFF form "WEBP"')
  const end = 8 + readU32le(header, 4)
  if (end > blob.size) throw new Error(`RIFF size exceeds blob length ${blob.size}`)
  let pos = 12
  while (pos + 8 <= end) {
    const chunk = new Uint8Array(await blob.slice(pos, pos + 8).arrayBuffer())
    const size = readU32le(chunk, 4)
    if (readAscii(chunk, 0, 4) === fourCC) return { start: pos + 8, size }
    pos += 8 + size + (size & 1)
  }
  return null
}

/**
 * The blob counterpart of `isProjectFile`: reads only chunk headers, so
 * listing a folder of large projects never loads their rasters.
 */
export async function sniffProjectBlob(blob: Blob): Promise<boolean> {
  try {
    return (await findBlobChunk(blob, PROJECT_MAGIC)) !== null
  } catch {
    return false
  }
}

/** The identity a project file carries, read without decoding any raster. */
export interface ProjectIdentity {
  id: string
  name: string
}

/**
 * Read a project file's document id and name from its metadata chunk
 * alone; every format version keeps both at the top level of the JSON.
 * Throws when the blob is not a project file this app can read.
 */
export async function readProjectMeta(blob: Blob): Promise<ProjectIdentity> {
  const span = await findBlobChunk(blob, PROJECT_MAGIC)
  if (!span) throw new Error('not an MLX Draw project file (CDPJ chunk missing)')
  const payload = new Uint8Array(await blob.slice(span.start, span.start + span.size).arrayBuffer())
  if (payload.length !== span.size) throw new Error('CDPJ chunk truncated')
  const meta = parseMetaPayload(payload)
  if (typeof meta.id !== 'string' || typeof meta.name !== 'string') {
    throw new Error('project metadata has no id or name')
  }
  return { id: meta.id, name: meta.name }
}

export async function decode(buffer: ArrayBuffer): Promise<DecodedProject> {
  const bytes = new Uint8Array(buffer)
  const { chunksStart, chunksEnd } = parseRiff(bytes, 'WEBP')
  const chunks = readChunks(bytes, chunksStart, chunksEnd)

  const metaChunks = chunks.filter((chunk) => chunk.fourCC === PROJECT_MAGIC)
  if (metaChunks.length === 0) {
    throw new Error('not an MLX Draw project file (CDPJ chunk missing)')
  }
  const [metaPayload] = metaChunks.map((chunk) => chunk.payload)
  if (metaChunks.length > 1 || !metaPayload)
    throw new Error(`expected one CDPJ chunk, found ${metaChunks.length}`)
  const parsed = parseMetaPayload(metaPayload)
  if (!Array.isArray(parsed.sprites)) throw new Error('project metadata has no sprites array')
  const meta = parsed as ProjectMeta

  const rasters = chunks.filter((chunk) => chunk.fourCC === SPRITE_CHUNK)
  const expected = 2 * meta.sprites.length
  if (rasters.length !== expected) {
    throw new Error(
      `sprite raster count mismatch: found ${rasters.length} CDPF chunks, expected ${expected} (content + mask per sprite)`,
    )
  }

  const triplets: DecodedFramePair[] = []
  for (let index = 0; index < meta.sprites.length; index++) {
    const content = rasters[2 * index]
    const mask = rasters[2 * index + 1]
    if (!content || !mask) throw new Error(`CDPF chunks missing for sprite index ${index}`)
    triplets.push({
      content: await decodeWebpSurface(content.payload),
      mask: await decodeWebpSurface(mask.payload),
    })
  }
  return { meta, triplets }
}

// ---------------------------------------------------------------------------
// Document → project blob (autosave + "Save Project")
// ---------------------------------------------------------------------------

/**
 * The complete project blob for a document — the exact artifact both
 * autosave stores to IndexedDB and "Save Project" downloads. The cover is
 * the PNG export's picture, about one megapixel (`flattenDocumentFitted`),
 * so OS previews of the .webp show the whole document while its cost stays
 * fixed however large the document grows. An empty document falls back to
 * the blank frame at the configured canvas size.
 */
export async function encodeDocument(doc: Document, onProgress?: EncodeProgress): Promise<Blob> {
  return encode(doc, flattenDocumentFitted(doc), onProgress)
}
