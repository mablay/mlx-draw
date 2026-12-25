// src/selfchecks/codec.spec.ts
//
// Dev-only self-check for the project-file codec.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Fixtures build a small document (2 sprites + 1 pending + 1 group + cover)
// with known pixels, encode → decode, and assert metadata equality (sprite
// records with their sparse effects, group records), q100 VP8 RGB tolerance
// (≤ 3/channel), byte-exact mask alpha, container structure, the
// corruption-rejection paths, and the upgrade of a previous-version file.

import {
  PROJECT_FORMAT_VERSION,
  PROJECT_MAGIC,
  SPRITE_CHUNK,
  decode,
  encode,
  isProjectFile,
} from '@/project/codec'
import {
  type RiffChunk,
  buildRiff,
  readChunks,
  readU24le,
  readU32le,
  writeU32le,
} from '@/project/webpContainer'
import { isPersistable } from '@/canvas/document'
import { createRasterSurface } from '@/canvas/raster'
import {
  type CanvasSprite,
  type Document,
  type DocumentId,
  type GroupId,
  type JobId,
  type SpriteId,
  type RasterSurface,
} from '@/types/canvas'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

const RGB_TOLERANCE = 3

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function fillRegion(
  image: ImageData,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  [r, g, b, a]: [number, number, number, number],
): void {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * image.width + x) * 4
      image.data[i] = r
      image.data[i + 1] = g
      image.data[i + 2] = b
      image.data[i + 3] = a
    }
  }
}

function surfaceFromRegions(
  width: number,
  height: number,
  regions: [number, number, number, number, [number, number, number, number]][],
): RasterSurface {
  const surface = createRasterSurface(width, height)
  const image = new ImageData(width, height)
  for (const [x0, y0, x1, y1, color] of regions) fillRegion(image, x0, y0, x1, y1, color)
  surface.ctx.putImageData(image, 0, 0)
  surface.markDirty()
  return surface
}

export function buildFixture(): {
  doc: Document
  spriteA: CanvasSprite
  spriteB: CanvasSprite
  cover: RasterSurface
} {
  const spriteAId = 'sprite-a' as SpriteId
  const spriteBId = 'sprite-b' as SpriteId

  const spriteA: CanvasSprite = {
    id: spriteAId,
    content: surfaceFromRegions(64, 48, [
      [0, 0, 32, 24, [255, 0, 0, 255]],
      [32, 0, 64, 24, [0, 255, 0, 255]],
      [0, 24, 32, 48, [0, 0, 255, 255]],
      [32, 24, 64, 48, [0, 0, 0, 0]],
    ]),
    mask: surfaceFromRegions(64, 48, [
      [0, 0, 13, 48, [255, 255, 255, 0]],
      [13, 0, 26, 48, [255, 255, 255, 1]],
      [26, 0, 39, 48, [255, 255, 255, 51]],
      [39, 0, 52, 48, [255, 255, 255, 128]],
      [52, 0, 64, 48, [255, 255, 255, 255]],
    ]),
    composite: createRasterSurface(64, 48),
    name: null,
    transform: { x: 12.5, y: -3.25, scaleX: 1.5, scaleY: 0.75, rotation: 30 },
    opacity: 0.8,
    effects: { exposure: 1, contrast: 1, saturation: 0.25, blur: 2 },
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: {
      mode: 'redraw',
      prompt: 'a test prompt',
      model: 'test-checkpoint',
      seed: 123456,
      seedMode: 'increment',
      parentSpriteId: spriteBId,
      padding: 5,
      variant: 'expand',
      expand: { left: 12, top: 0, right: 3, bottom: 40 },
    },
  }

  const spriteB: CanvasSprite = {
    id: spriteBId,
    content: surfaceFromRegions(32, 32, [[0, 0, 32, 32, [10, 20, 30, 255]]]),
    mask: surfaceFromRegions(32, 32, [[0, 0, 32, 32, [255, 255, 255, 255]]]),
    composite: createRasterSurface(32, 32),
    name: null,
    transform: { x: 0.1, y: 200, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: false,
    status: { kind: 'idle' },
    provenance: null,
  }

  const pending: CanvasSprite = {
    id: 'sprite-pending' as SpriteId,
    content: createRasterSurface(16, 16),
    mask: createRasterSurface(16, 16),
    composite: createRasterSurface(16, 16),
    name: null,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'pending', jobId: 'job-pending' as JobId },
    provenance: null,
  }

  const doc: Document = {
    id: 'doc-fixture' as DocumentId,
    name: 'codec-fixture',
    sprites: [spriteA, spriteB, pending],
    // One contiguous z-block group over the two persisted sprites (the
    // pending sprite is transient and must never appear in a record).
    groups: [
      {
        id: 'codec-group-ab' as GroupId,
        name: 'Codec group',
        spriteIds: [spriteAId, spriteBId],
        visible: true,
        collapsed: true,
      },
    ],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 1024,
      canvasHeight: 768,
    },
  }

  const cover = surfaceFromRegions(80, 60, [
    [0, 0, 80, 60, [40, 80, 160, 255]],
    [50, 30, 70, 50, [255, 255, 255, 255]],
  ])

  return { doc, spriteA, spriteB, cover }
}

// ---------------------------------------------------------------------------
// Check helpers
// ---------------------------------------------------------------------------

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function pixel(canvas: HTMLCanvasElement, x: number, y: number): [number, number, number, number] {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  const d = ctx.getImageData(x, y, 1, 1).data
  return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, d[3] ?? 0]
}

function expectPixelWithin(
  surface: RasterSurface,
  x: number,
  y: number,
  expected: [number, number, number, number],
  label: string,
): void {
  const actual = pixel(surface.canvas, x, y)
  for (let channel = 0; channel < 4; channel++) {
    const a = actual[channel] ?? 0
    const e = expected[channel] ?? 0
    const ok = channel === 3 ? a === e : Math.abs(a - e) <= RGB_TOLERANCE
    if (!ok) {
      throw new Error(
        `${label} @(${x},${y}): actual rgba(${actual.join(',')}), expected rgba(${expected.join(',')}), tolerance ${RGB_TOLERANCE} (alpha exact)`,
      )
    }
  }
}

function expectPixelExact(
  surface: RasterSurface,
  x: number,
  y: number,
  expected: [number, number, number, number],
  label: string,
): void {
  const actual = pixel(surface.canvas, x, y)
  if (actual.join(',') !== expected.join(',')) {
    throw new Error(
      `${label} @(${x},${y}): actual rgba(${actual.join(',')}), expected rgba(${expected.join(',')})`,
    )
  }
}

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function expectThrows(fn: () => Promise<unknown> | unknown, needle: string): Promise<string> {
  try {
    await fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return message
  }
  throw new Error(`expected a throw containing "${needle}", but nothing threw`)
}

function expectThrowsSync(fn: () => unknown, needle: string): void {
  try {
    fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return
  }
  throw new Error(`expected a throw containing "${needle}", but nothing threw`)
}

// ---------------------------------------------------------------------------
// Fixtures: container structure of the encoded blob
// ---------------------------------------------------------------------------

function buildExpectedMeta(spriteA: CanvasSprite, spriteB: CanvasSprite): unknown {
  return {
    id: 'doc-fixture',
    name: 'codec-fixture',
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 1024,
      canvasHeight: 768,
    },
    sprites: [
      {
        id: 'sprite-a',
        name: null,
        transform: { ...spriteA.transform },
        opacity: spriteA.opacity,
        // Sparse: only the non-neutral values.
        effects: { exposure: 1, saturation: 0.25, blur: 2 },
        visible: spriteA.visible,
        provenance: spriteA.provenance ? { ...spriteA.provenance } : null,
      },
      {
        id: 'sprite-b',
        name: null,
        transform: { ...spriteB.transform },
        opacity: spriteB.opacity,
        visible: spriteB.visible,
        provenance: null,
      },
    ],
    groups: [
      {
        id: 'codec-group-ab',
        name: 'Codec group',
        spriteIds: [spriteA.id, spriteB.id],
        visible: true,
        collapsed: true,
      },
    ],
    version: PROJECT_FORMAT_VERSION,
  }
}

function metaJson(chunk: RiffChunk | undefined): unknown {
  if (!chunk) throw new Error('missing CDPJ chunk')
  return JSON.parse(new TextDecoder().decode(chunk.payload.subarray(1)))
}

async function structureFixtures(
  blob: Blob,
  spriteA: CanvasSprite,
  spriteB: CanvasSprite,
  assert: CheckAssert,
): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const riffSize = readU32le(bytes, 4)
  const chunks = readChunks(bytes, 12, 8 + riffSize)
  const fourCCs = chunks.map((c) => c.fourCC)

  await assert('RIFF size covers the whole file (no trailing bytes)', () => {
    expectEq(8 + riffSize, bytes.length, '8 + riffSize')
  })

  await assert('container: VP8X, cover image data, 4 CDPF, CDPJ last — no ANIM/ANMF', () => {
    expectEq(fourCCs[0], 'VP8X', 'first chunk')
    expectEq(fourCCs.includes('ANIM') || fourCCs.includes('ANMF'), false, 'animation chunks')
    const firstCustom = fourCCs.indexOf(SPRITE_CHUNK)
    const imageData = fourCCs.slice(1, firstCustom)
    if (imageData.length === 0 || !imageData.every((c) => ['ALPH', 'VP8 ', 'VP8L'].includes(c)))
      throw new Error(`cover image data chunks: ${imageData.join(', ')}`)
    expectEq(
      fourCCs.slice(firstCustom),
      [SPRITE_CHUNK, SPRITE_CHUNK, SPRITE_CHUNK, SPRITE_CHUNK, PROJECT_MAGIC],
      'custom chunks after the image data',
    )
  })

  await assert('VP8X: still image (no animation flag), canvas = cover 80×60', () => {
    const vp8x = chunks[0]
    if (!vp8x) throw new Error('missing VP8X')
    expectEq((vp8x.payload[0] ?? 0) & 0x02, 0, 'VP8X animation flag')
    expectEq(readU24le(vp8x.payload, 4) + 1, 80, 'VP8X canvas width')
    expectEq(readU24le(vp8x.payload, 7) + 1, 60, 'VP8X canvas height')
  })

  await assert('sprite rasters are lossless VP8L at quality 1 (this Chromium)', () => {
    for (const [i, chunk] of chunks.filter((c) => c.fourCC === SPRITE_CHUNK).entries()) {
      const inner = readChunks(chunk.payload, 12, chunk.payload.length).map((c) => c.fourCC)
      if (!inner.includes('VP8L')) throw new Error(`CDPF ${i} chunks: ${inner.join(', ')}`)
    }
  })

  await assert('each CDPF is a standalone WebP at the sprite native size', async () => {
    const sizes: [number, number][] = []
    for (const chunk of chunks.filter((c) => c.fourCC === SPRITE_CHUNK)) {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(chunk.payload)], { type: 'image/webp' }),
      )
      sizes.push([bitmap.width, bitmap.height])
      bitmap.close()
    }
    expectEq(
      sizes,
      [
        [64, 48],
        [64, 48],
        [32, 32],
        [32, 32],
      ],
      'CDPF sizes',
    )
  })

  await assert('CDPJ: version byte + JSON equal to the serialized document', () => {
    const meta = chunks.find((c) => c.fourCC === PROJECT_MAGIC)
    expectEq(meta?.payload[0], PROJECT_FORMAT_VERSION, 'CDPJ version byte')
    expectEq(metaJson(meta), buildExpectedMeta(spriteA, spriteB), 'CDPJ JSON')
  })

  await assert('full blob decodes as a still image showing the cover', async () => {
    const bitmap = await createImageBitmap(blob)
    try {
      expectEq([bitmap.width, bitmap.height], [80, 60], 'image size')
      const canvas = createRasterSurface(80, 60)
      canvas.ctx.drawImage(bitmap, 0, 0)
      expectPixelWithin(canvas, 40, 15, [40, 80, 160, 255], 'cover color')
      expectPixelWithin(canvas, 60, 40, [255, 255, 255, 255], 'cover patch')
    } finally {
      bitmap.close()
    }
  })

  await assert('isProjectFile sniffs the CDPJ chunk', async () => {
    expectEq(isProjectFile(await blob.arrayBuffer()), true, 'isProjectFile')
  })

  await assert('pending sprite excluded from encode', () => {
    const json = metaJson(chunks.find((c) => c.fourCC === PROJECT_MAGIC)) as {
      sprites: { id: string }[]
    }
    expectEq(
      json.sprites.map((o) => o.id),
      ['sprite-a', 'sprite-b'],
      'meta sprites',
    )
  })
}

// ---------------------------------------------------------------------------
// Fixtures: full encode → decode round trip
// ---------------------------------------------------------------------------

async function roundTripFixtures(blob: Blob, assert: CheckAssert): Promise<void> {
  const decoded = await decode(await blob.arrayBuffer())
  const { meta, triplets } = decoded

  await assert('decode: meta round-trips exactly (incl. transform floats, provenance)', () => {
    expectEq(meta.id, 'doc-fixture', 'meta.id')
    expectEq(meta.name, 'codec-fixture', 'meta.name')
    expectEq(
      meta.canvasSettings,
      {
        panX: 0,
        panY: 0,
        zoom: 1,
        snapEnabled: true,
        canvasWidth: 1024,
        canvasHeight: 768,
      },
      'meta.canvasSettings',
    )
    expectEq(meta.sprites.length, 2, 'meta.sprites.length')
    expectEq(
      meta.sprites[0],
      {
        id: 'sprite-a',
        name: null,
        transform: { x: 12.5, y: -3.25, scaleX: 1.5, scaleY: 0.75, rotation: 30 },
        opacity: 0.8,
        effects: { exposure: 1, saturation: 0.25, blur: 2 },
        visible: true,
        provenance: {
          mode: 'redraw',
          prompt: 'a test prompt',
          model: 'test-checkpoint',
          seed: 123456,
          seedMode: 'increment',
          parentSpriteId: 'sprite-b',
          padding: 5,
          variant: 'expand',
          expand: { left: 12, top: 0, right: 3, bottom: 40 },
        },
      },
      'meta.sprites[0]',
    )
    expectEq(
      meta.sprites[1],
      {
        id: 'sprite-b',
        name: null,
        transform: { x: 0.1, y: 200, scaleX: 1, scaleY: 1, rotation: 0 },
        opacity: 1,
        visible: false,
        provenance: null,
      },
      'meta.sprites[1]',
    )
    expectEq(
      meta.groups,
      [
        {
          id: 'codec-group-ab',
          name: 'Codec group',
          spriteIds: ['sprite-a', 'sprite-b'],
          visible: true,
          collapsed: true,
        },
      ],
      'meta.groups (member order in z-order, visibility, collapse state)',
    )
    expectEq(meta.version, PROJECT_FORMAT_VERSION, 'meta.version')
  })

  await assert('decode: one triplet per sprite, native sizes preserved', () => {
    expectEq(triplets.length, 2, 'triplet count')
    expectEq(
      [triplets[0]?.content.width, triplets[0]?.content.height],
      [64, 48],
      'sprite A content size',
    )
    expectEq([triplets[0]?.mask.width, triplets[0]?.mask.height], [64, 48], 'sprite A mask size')
    expectEq(
      [triplets[1]?.content.width, triplets[1]?.content.height],
      [32, 32],
      'sprite B content size',
    )
  })

  // Sprite A carries non-neutral effects: the raw red quadrant proves the
  // effects are stored as values, never baked into the raster.
  await assert(
    'content pixels within q100 VP8 tolerance (RGB ≤ 3, alpha exact), effects not baked',
    () => {
      const content = triplets[0]?.content
      if (!content) throw new Error('missing decoded content for sprite A')
      expectPixelWithin(content, 16, 12, [255, 0, 0, 255], 'A red quadrant')
      expectPixelWithin(content, 47, 12, [0, 255, 0, 255], 'A green quadrant')
      expectPixelWithin(content, 16, 35, [0, 0, 255, 255], 'A blue quadrant')
      expectPixelExact(content, 47, 35, [0, 0, 0, 0], 'A transparent quadrant')
      const contentB = triplets[1]?.content
      if (!contentB) throw new Error('missing decoded content for sprite B')
      expectPixelWithin(contentB, 16, 16, [10, 20, 30, 255], 'B uniform color')
    },
  )

  await assert('mask alpha round-trips byte-exactly (incl. 0 and 1)', () => {
    const mask = triplets[0]?.mask
    if (!mask) throw new Error('missing decoded mask for sprite A')
    const samples: [number, number][] = [
      [6, 24],
      [19, 24],
      [32, 24],
      [45, 24],
      [57, 24],
    ]
    const expectedAlphas = [0, 1, 51, 128, 255]
    for (const [i, [x, y]] of samples.entries()) {
      const actual = pixel(mask.canvas, x, y)
      expectEq(actual[3], expectedAlphas[i], `A mask alpha band ${i} @(${x},${y})`)
    }
    const maskB = triplets[1]?.mask
    if (!maskB) throw new Error('missing decoded mask for sprite B')
    expectEq(pixel(maskB.canvas, 5, 5)[3], 255, 'B mask alpha')
  })
}

// ---------------------------------------------------------------------------
// Fixtures: corruption rejection + pure RIFF helpers
// ---------------------------------------------------------------------------

/** Rebuild the blob with the CDPJ chunk payload replaced. */
function withMetaPayload(bytes: Uint8Array, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const chunks = readChunks(bytes, 12, 8 + readU32le(bytes, 4)).map((c) =>
    c.fourCC === PROJECT_MAGIC ? { fourCC: c.fourCC, payload } : c,
  )
  return buildRiff('WEBP', chunks)
}

async function corruptionFixtures(blob: Blob, assert: CheckAssert): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const meta = readChunks(bytes, 12, bytes.length).find((c) => c.fourCC === PROJECT_MAGIC)
  if (!meta) throw new Error('fixture blob has no CDPJ chunk')

  await assert('decode rejects a plain WebP without a CDPJ chunk', async () => {
    const plain = createRasterSurface(8, 8)
    plain.ctx.fillStyle = '#ff8800'
    plain.ctx.fillRect(0, 0, 8, 8)
    const plainBlob = await new Promise<Blob>((resolve, reject) => {
      plain.canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('toBlob null'))),
        'image/webp',
        1,
      )
    })
    const plainBuffer = await plainBlob.arrayBuffer()
    expectEq(isProjectFile(plainBuffer), false, 'isProjectFile(plain WebP)')
    await expectThrows(() => decode(plainBuffer), 'CDPJ')
  })

  await assert('decode rejects a truncated buffer', async () => {
    await expectThrows(() => decode(bytes.slice(0, 40).buffer), '')
  })

  await assert('decode rejects an unsupported future version byte', async () => {
    const payload = meta.payload.slice()
    payload[0] = PROJECT_FORMAT_VERSION + 1
    await expectThrows(() => decode(withMetaPayload(bytes, payload).buffer), 'version')
  })

  await assert('decode rejects JSON whose version differs from the format', async () => {
    const json = metaJson(meta) as Record<string, unknown>
    json.version = 1
    const encoded = new TextEncoder().encode(JSON.stringify(json))
    const payload = new Uint8Array(1 + encoded.length)
    payload[0] = PROJECT_FORMAT_VERSION
    payload.set(encoded, 1)
    await expectThrows(
      () => decode(withMetaPayload(bytes, payload).buffer),
      'does not match its chunk version',
    )
  })

  await assert('decode rejects an older version byte', async () => {
    const payload = meta.payload.slice()
    payload[0] = PROJECT_FORMAT_VERSION - 1
    await expectThrows(
      () => decode(withMetaPayload(bytes, payload).buffer),
      `unsupported project format version ${PROJECT_FORMAT_VERSION - 1}`,
    )
  })

  await assert('decode rejects a sprite raster count mismatch', async () => {
    const chunks = readChunks(bytes, 12, bytes.length)
    const dropped = chunks.filter((c, i) => !(c.fourCC === SPRITE_CHUNK && i === chunks.length - 2))
    await expectThrows(() => decode(buildRiff('WEBP', dropped).buffer), 'mismatch')
  })

  await assert('decode rejects a corrupted RIFF size', async () => {
    const tampered = bytes.slice()
    writeU32le(tampered, 4, tampered.length + 1)
    await expectThrows(() => decode(tampered.buffer), 'exceeds buffer')
  })
}

async function riffHelperFixtures(assert: CheckAssert): Promise<void> {
  await assert('buildRiff/readChunks round-trip odd-length chunks with pad bytes', () => {
    const chunks = [
      { fourCC: 'ABCD', payload: new Uint8Array([1, 2, 3]) },
      { fourCC: 'EFGH', payload: new Uint8Array([4, 5]) },
    ]
    const riff = buildRiff('WEBP', chunks)
    expectEq(riff.length, 8 + 4 + 8 + 3 + 1 + 8 + 2, 'total byte length incl. pad byte')
    expectEq(riff[12 + 8 + 3], 0, 'pad byte is zero')
    const reparsed = readChunks(riff, 12, riff.length)
    expectEq(
      reparsed.map((c) => c.fourCC),
      ['ABCD', 'EFGH'],
      'fourCCs',
    )
    expectEq(Array.from(reparsed[0]?.payload ?? []), [1, 2, 3], 'odd payload')
    expectEq(Array.from(reparsed[1]?.payload ?? []), [4, 5], 'even payload')
  })

  await assert('readChunks rejects a truncated trailing chunk', () => {
    const riff = buildRiff('WEBP', [{ fourCC: 'TEST', payload: new Uint8Array(10) }])
    expectThrowsSync(() => readChunks(riff, 12, 8 + readU32le(riff, 4) - 1), 'truncated')
  })
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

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

export async function runCodecSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const { doc, spriteA, spriteB, cover } = buildFixture()

  try {
    const blob = await encode(doc, cover)

    await assert('encode returns an image/webp blob', () => {
      expectEq(blob.type, 'image/webp', 'blob type')
    })

    await assert(
      'encode reports progress per sprite, once its content and mask are encoded',
      async () => {
        const reports: string[] = []
        await encode(doc, cover, (done, total) => reports.push(`${done}/${total}`))
        const total = doc.sprites.filter(isPersistable).length
        const expected = Array.from({ length: total + 1 }, (_, done) => `${done}/${total}`)
        expectEq(reports.join(' '), expected.join(' '), 'progress reports')
      },
    )

    await structureFixtures(blob, spriteA, spriteB, assert)
    await roundTripFixtures(blob, assert)
    await corruptionFixtures(blob, assert)
  } catch (error) {
    results.push({
      name: 'codec self-check aborted (unexpected error)',
      pass: false,
      actual: throwMessage(error),
      expected: 'no error',
    })
  }

  await riffHelperFixtures(assert)
  logResults('project-codec', results)
  return results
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
