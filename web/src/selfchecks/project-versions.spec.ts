// src/selfchecks/project-versions.spec.ts
//
// Dev-only self-check for opening project files of other format versions
// (@doc docs/project-file-format.md#versions).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `samples/` holds one stored project per format version. They stand for the
// files users have: when a check here fails, the reader is wrong, never the
// sample. The checks also open files as a newer app could write them.

import { isNewerProjectFile, PROJECT_FORMAT_VERSION, readProjectMeta } from '@/project/codec'
import { openProject } from '@/project/openProject'
import { type RiffChunk, buildRiff, readChunks } from '@/project/webpContainer'
import type { Document, RasterSurface } from '@/types/canvas'

interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const SAMPLE_V4 = new URL('./samples/project-v4.webp', import.meta.url).href
const SAMPLE_V5 = new URL('./samples/project-v5.webp', import.meta.url).href

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function pixel(surface: RasterSurface, x: number, y: number): number[] {
  return Array.from(surface.ctx.getImageData(x, y, 1, 1).data)
}

/** Every sample holds the same scene; version 5 adds the square's hue. */
function checkSample(doc: Document, version: number, hue: number): void {
  expectEq([doc.id, doc.name], [`sample-v${version}`, `Sample version ${version}`], 'identity')
  expectEq(
    doc.canvasSettings,
    { panX: 10, panY: -20, zoom: 1.5, snapEnabled: false, canvasWidth: 512, canvasHeight: 384 },
    'canvas settings',
  )
  expectEq(
    doc.sprites.map((s) => [s.id, s.name, s.opacity, s.visible, s.status.kind]),
    [
      ['square', 'Square', 0.8, true, 'idle'],
      ['circle', null, 1, false, 'idle'],
      ['label', 'Label', 1, true, 'idle'],
    ],
    'sprites',
  )
  const [square, circle, label] = doc.sprites
  if (!square || !circle || !label) throw new Error('sprites missing')
  expectEq(
    square.transform,
    { x: 12.5, y: -3.25, scaleX: 1.5, scaleY: 0.75, rotation: 30 },
    'transform',
  )
  expectEq(
    square.effects,
    { exposure: 0.5, contrast: 1.2, saturation: 0.5, hue, blur: 2 },
    'effects',
  )
  expectEq(
    circle.effects,
    { exposure: 0, contrast: 1, saturation: 1, hue: 0, blur: 0 },
    'neutral effects',
  )
  expectEq(
    square.provenance,
    {
      mode: 'redraw',
      prompt: 'a red square',
      model: 'sample-model',
      seed: 1234,
      seedMode: 'increment',
      parentSpriteId: 'circle',
      padding: 5,
      retainPercent: 70,
      effort: 8,
      band: { grow: 2, fade: 4, protect: false, edge: 0 },
      variant: 'refine',
    },
    'generation provenance',
  )
  expectEq(
    circle.provenance,
    { mode: 'entityMask', frame: { x: 1, y: 2, width: 30, height: 40 } },
    'cut-out provenance',
  )
  expectEq(
    label.text,
    {
      content: 'Hello\nworld',
      fontId: 'lora',
      fontSize: 24,
      color: '#3366cc',
      bold: true,
      italic: false,
      align: 'left',
      verticalAlign: 'top',
    },
    'text',
  )
  expectEq([square.text, label.provenance], [null, null], 'absent records')
  expectEq(
    doc.groups,
    [
      {
        id: 'shapes',
        name: 'Shapes',
        spriteIds: ['square', 'circle'],
        visible: true,
        collapsed: true,
      },
    ],
    'groups',
  )
  // Content, mask and the composite rebuilt from both.
  expectEq([square.content.width, square.content.height], [64, 48], 'raster size')
  expectEq(pixel(square.content, 10, 10), [200, 40, 40, 255], 'content pixel')
  expectEq(pixel(square.mask, 10, 10)[3], 255, 'mask, shown half')
  expectEq(pixel(square.mask, 50, 10)[3], 0, 'mask, hidden half')
  expectEq(pixel(square.composite, 50, 10)[3], 0, 'composite, hidden half')
  expectEq(pixel(circle.content, 16, 16), [40, 160, 80, 255], 'second sprite pixel')
}

type Json = Record<string, unknown>

/** The sample as another version could have written it. */
function rewrite(
  sample: ArrayBuffer,
  version: number,
  edit: (meta: Json) => void = () => {},
  extra: RiffChunk[] = [],
): ArrayBuffer {
  const bytes = new Uint8Array(sample)
  const chunks = readChunks(bytes, 12, bytes.length).map((chunk) => {
    if (chunk.fourCC !== 'CDPJ') return chunk
    const meta = JSON.parse(new TextDecoder().decode(chunk.payload.subarray(1))) as Json
    meta.version = version
    edit(meta)
    const json = new TextEncoder().encode(JSON.stringify(meta))
    return { fourCC: 'CDPJ', payload: new Uint8Array([version, ...json]) }
  })
  return buildRiff('WEBP', [...chunks, ...extra]).buffer
}

async function openError(buffer: ArrayBuffer): Promise<string> {
  try {
    await openProject(buffer)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('the file opened, expected an error')
}

export async function runProjectVersionsSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: String(error), expected: 'pass' })
    }
  }

  const sample = await (await fetch(SAMPLE_V4)).arrayBuffer()
  const newer = PROJECT_FORMAT_VERSION + 1

  await check('the stored version 4 sample opens completely', async () => {
    const { document, warning } = await openProject(sample)
    checkSample(document, 4, 0)
    expectEq(warning, null, 'warning')
  })

  await check('the stored version 5 sample opens completely', async () => {
    const buffer = await (await fetch(SAMPLE_V5)).arrayBuffer()
    const { document, warning } = await openProject(buffer)
    checkSample(document, 5, -30)
    expectEq(warning, null, 'warning')
  })

  await check('a newer file with unknown keys and chunks opens with a warning', async () => {
    const file = rewrite(
      sample,
      newer,
      (meta) => {
        meta.clips = [{ chunk: 0 }]
        const [square] = meta.sprites as Json[]
        square!.shadow = { size: 4 }
        ;(square!.effects as Json).glow = 3
      },
      [{ fourCC: 'CDPV', payload: new Uint8Array([1, 2, 3]) }],
    )
    expectEq(isNewerProjectFile(file), true, 'newer')
    const { document, warning } = await openProject(file)
    checkSample(document, 4, 0)
    if (!warning?.includes('newer version')) throw new Error(`warning: ${warning}`)
    expectEq(
      await readProjectMeta(new Blob([file])),
      { id: document.id, name: document.name },
      'id',
    )
  })

  await check('missing keys and an unknown provenance get defaults', async () => {
    const file = rewrite(sample, newer, (meta) => {
      const [square, circle] = meta.sprites as Json[]
      for (const key of ['name', 'opacity', 'visible', 'effects']) delete square![key]
      circle!.provenance = { mode: 'somethingNew' }
      delete meta.groups
    })
    const { document } = await openProject(file)
    const [square, circle] = document.sprites
    expectEq([square?.name, square?.opacity, square?.visible], [null, 1, true], 'defaults')
    expectEq(circle?.provenance, null, 'provenance')
    expectEq(document.groups, [], 'groups')
  })

  await check('a newer file that cannot be read asks for an update', async () => {
    const file = rewrite(sample, newer, (meta) => delete meta.sprites)
    const message = await openError(file)
    if (!message.includes('update the app')) throw new Error(message)
  })

  await check('a damaged file of the current version keeps its own error', async () => {
    const message = await openError(
      rewrite(sample, PROJECT_FORMAT_VERSION, (meta) => delete meta.sprites),
    )
    expectEq(message, 'project metadata has no sprites array', 'message')
  })

  return results
}
