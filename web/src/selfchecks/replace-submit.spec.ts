// src/selfchecks/replace-submit.spec.ts
//
// Self-check fixtures for the Replace and Blend submission: the request
// (variant replace, the change mask always uploaded, a strip for Replace
// only, the full schedule,
// never feather, start sigma, auto-colour or grow), the extract and the mask
// at the crop's render size, the result sprite (the crop's rect in the
// world, opaque wherever the change mask or its strip is above 0; elsewhere transparent for
// Replace, at least the source's mask for Blend), its provenance (the variant, no band, retain or padding),
// the refusals that send nothing (an empty mask, Blend without an edge), and
// undo removing the result. The job transport is stubbed (fetch +
// WebSocket); no backend needed.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'
import { changesPixel, drawSourceMask } from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import { replaceShape, sceneBoundsInSource, type ReplaceShapeKind } from '@/canvas/replaceMask'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, GenerationParams, SpriteId, Transform } from '@/types/canvas'
import { DEFAULT_EFFORT } from '@/types/canvas'

const PARAMS: GenerationParams = {
  prompt: 'a cat on the sill',
  seed: 7,
  seedMode: 'fixed',
  model: 'test-model',
  // Refine settings that a Replace submission must never send.
  retainPercent: 50,
  paddingPercent: 10,
  autoColor: true,
  band: { grow: 2, fade: 2, protect: true, edge: 1 },
}

const FORBIDDEN = ['feather', 'start_sigma', 'auto_color', 'grow'] as const

/** A sprite with `color` content and a mask drawn by `paintMask` (white on transparent). */
function sprite(
  id: string,
  width: number,
  height: number,
  transform: Transform,
  color: string,
  paintMask: (ctx: CanvasRenderingContext2D) => void,
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = color
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.content.markDirty()
  triplet.mask.ctx.clearRect(0, 0, width, height)
  triplet.mask.ctx.fillStyle = 'white'
  paintMask(triplet.mask.ctx)
  triplet.mask.markDirty()
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

const IDENTITY: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }

function background(): CanvasSprite {
  return sprite('replace-bg', 1200, 900, IDENTITY, 'rgb(40, 90, 160)', (ctx) =>
    ctx.fillRect(0, 0, 1200, 900),
  )
}

/** A small hard disc on a large sprite: the crop lies inside the sprite. */
function smallDisc(transform: Transform): CanvasSprite {
  return sprite('replace-disc', 800, 600, transform, 'rgb(200, 60, 40)', (ctx) => {
    ctx.beginPath()
    ctx.arc(300, 260, 60, 0, Math.PI * 2)
    ctx.fill()
  })
}

/** A soft-edged disc filling most of its sprite: Blend has an edge. */
function softCutout(): CanvasSprite {
  return sprite(
    'replace-cutout',
    300,
    300,
    { ...IDENTITY, x: 400, y: 300 },
    'rgb(220, 200, 60)',
    (ctx) => {
      const g = ctx.createRadialGradient(150, 150, 100, 150, 150, 130)
      g.addColorStop(0, 'rgba(255,255,255,1)')
      g.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, 300, 300)
    },
  )
}

interface Captured {
  params: Record<string, unknown>
  hasMask: boolean
  extractDims: { width: number; height: number }
  maskDims: { width: number; height: number } | null
  stripDims: { width: number; height: number } | null
}

async function blobDims(blob: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(blob)
  const dims = { width: bitmap.width, height: bitmap.height }
  bitmap.close()
  return dims
}

/** Run `body` with only `sprites` in the document and the transport stubbed. */
async function withFixture(
  sprites: CanvasSprite[],
  body: (posts: Captured[]) => Promise<void>,
): Promise<void> {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoDepth = stack.stack.value.undoable.length
  const prefsSnapshot = prefs.lastGenerationParams.value
  const posts: Captured[] = []
  const pending: Promise<void>[] = []
  const restoreFetch = stubFetch((url, init) => {
    if (init?.method !== 'POST' || !url.endsWith('/jobs')) return jsonResponse(503, {})
    const form = init.body as FormData
    const extract = form.get('extract_png') as Blob
    const mask = form.get('mask_png') as Blob | null
    const strip = form.get('strip_png') as Blob | null
    pending.push(
      (async () => {
        posts.push({
          params: JSON.parse(String(form.get('params'))) as Record<string, unknown>,
          hasMask: mask !== null,
          extractDims: await blobDims(extract),
          maskDims: mask ? await blobDims(mask) : null,
          stripDims: strip ? await blobDims(strip) : null,
        })
      })(),
    )
    return jsonResponse(200, { job_id: 'replace-spec-job' })
  })
  const restoreWs = stubWebSocket()
  doc.sprites.value.length = 0
  for (const s of sprites) doc.addSprite(s)
  try {
    await body(posts)
    await Promise.all(pending)
  } finally {
    // End any live job so the active-job slot is free for the next fixture.
    for (const ws of FakeWebSocket.instances) {
      ws.serverOpen()
      ws.serverText({ type: 'cancelled' })
    }
    while (stack.stack.value.undoable.length > undoDepth) stack.undo()
    restoreWs()
    restoreFetch()
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
    session.replaceSelection(selectionSnapshot)
    prefs.lastGenerationParams.value = prefsSnapshot
  }
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function near(a: { x: number; y: number }, b: { x: number; y: number }, tol = 0.5): boolean {
  return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol
}

export async function runReplaceSubmitSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: unknown, expected: unknown): void {
    results.push({ name, pass, actual: JSON.stringify(actual), expected: JSON.stringify(expected) })
  }

  const cases: { label: string; kind: ReplaceShapeKind; source: () => CanvasSprite }[] = [
    { label: 'replace', kind: 'replace', source: () => smallDisc(IDENTITY) },
    {
      label: 'replace rotated',
      kind: 'replace',
      source: () => smallDisc({ x: 200, y: 100, scaleX: 0.8, scaleY: 0.8, rotation: 30 }),
    },
    { label: 'blend', kind: 'blend', source: softCutout },
  ]

  for (const c of cases) {
    const source = c.source()
    await withFixture([background(), source], async (posts) => {
      const jobs = useJobsStore()
      const scene = sceneBoundsInSource(useDocumentStore().document.value, source)
      const submission = await jobs.submitReplace(source.id, PARAMS, c.kind)
      await flush()
      check(`${c.label}: submitted`, submission.submitted, submission.submitted, true)
      if (!submission.submitted) return
      await flush()
      const post = posts[0]
      check(`${c.label}: one job posted`, posts.length === 1, posts.length, 1)
      if (!post) return

      const p = post.params
      check(
        `${c.label}: redraw mode with the replace variant`,
        p.mode === 'redraw' && p.variant === 'replace',
        { mode: p.mode, variant: p.variant },
        { mode: 'redraw', variant: 'replace' },
      )
      const sent = FORBIDDEN.filter((name) => name in p)
      check(`${c.label}: no forbidden fields`, sent.length === 0, sent, [])
      const steps = (p.schedule as { steps?: number } | undefined)?.steps
      check(`${c.label}: default effort`, steps === DEFAULT_EFFORT, steps, DEFAULT_EFFORT)
      check(`${c.label}: mask uploaded`, post.hasMask, post.hasMask, true)

      const built = replaceShape(source, c.kind, scene)
      if (!built.ok) {
        check(`${c.label}: shape builds`, false, built.reason, 'ok')
        return
      }
      const { crop, mask } = built.shape
      const cropDims = { width: crop.width, height: crop.height }
      check(
        `${c.label}: extract and mask at the crop's render size`,
        JSON.stringify(post.extractDims) === JSON.stringify(cropDims) &&
          JSON.stringify(post.maskDims) === JSON.stringify(cropDims),
        { extract: post.extractDims, mask: post.maskDims },
        cropDims,
      )
      const stripDims = c.kind === 'replace' ? cropDims : null
      check(
        `${c.label}: a strip at the render size for Replace, none for Blend`,
        JSON.stringify(post.stripDims) === JSON.stringify(stripDims),
        post.stripDims,
        stripDims,
      )

      const result = useDocumentStore().sprites.value.find((s) => s.id === submission.spriteId)
      if (!result) {
        check(`${c.label}: result sprite exists`, false, 'missing', 'present')
        return
      }
      // The result's rect is the crop's rect in the world.
      const src = spriteWorldTransform(source)
      const res = spriteWorldTransform(result)
      const m = crop.margins
      const corners = [
        [src.point({ x: -m.left, y: -m.top }), res.point({ x: 0, y: 0 })],
        [
          src.point({ x: crop.localWidth - m.left, y: crop.localHeight - m.top }),
          res.point({ x: result.content.width, y: result.content.height }),
        ],
      ] as const
      check(
        `${c.label}: result covers the crop in the world`,
        corners.every(([a, b]) => near(a, b)),
        corners.map(([, b]) => b),
        corners.map(([a]) => a),
      )

      // Its mask: opaque wherever the change mask or its strip is above 0. Elsewhere a
      // Replace is transparent (a patch) and a Blend keeps at least the
      // source's mask over the crop.
      const resultAlpha = result.mask.ctx.getImageData(0, 0, mask.width, mask.height).data
      const sourceOverCrop = createRasterSurface(mask.width, mask.height)
      drawSourceMask(sourceOverCrop, source, crop.margins)
      const sourceAlpha = sourceOverCrop.ctx.getImageData(0, 0, mask.width, mask.height).data
      let changedNotOpaque = 0
      let wrongElsewhere = 0
      for (let i = 0; i < mask.values.length; i++) {
        const a = resultAlpha[i * 4 + 3] ?? 0
        if (changesPixel(mask, i)) {
          if (a !== 255) changedNotOpaque++
        } else if (c.kind === 'replace' ? a !== 0 : a < (sourceAlpha[i * 4 + 3] ?? 0)) {
          wrongElsewhere++
        }
      }
      check(
        `${c.label}: result mask opaque where changed, right elsewhere`,
        changedNotOpaque === 0 && wrongElsewhere === 0,
        { changedNotOpaque, wrongElsewhere },
        { changedNotOpaque: 0, wrongElsewhere: 0 },
      )

      const prov = result.provenance
      const recorded =
        prov && prov.mode === 'redraw'
          ? {
              variant: prov.variant,
              band: prov.band,
              retain: prov.retainPercent,
              padding: prov.padding,
              parent: prov.parentSpriteId,
            }
          : null
      check(
        `${c.label}: provenance records the variant, no band, retain or padding`,
        recorded !== null &&
          recorded.variant === c.kind &&
          recorded.band === undefined &&
          recorded.retain === undefined &&
          recorded.padding === undefined &&
          recorded.parent === source.id,
        recorded,
        { variant: c.kind, parent: source.id },
      )

      const label = jobs.activeJob.value?.variant
      check(`${c.label}: the active job carries the variant`, label === c.kind, label, c.kind)

      useCommandStack().undo()
      const gone = !useDocumentStore().sprites.value.some((s) => s.id === submission.spriteId)
      check(`${c.label}: undo removes the result`, gone, gone, true)
    })
  }

  // Refusals send nothing.
  const refusals: { label: string; kind: ReplaceShapeKind; source: CanvasSprite }[] = [
    {
      label: 'empty mask',
      kind: 'replace',
      source: sprite('replace-empty', 200, 200, IDENTITY, 'red', () => {}),
    },
    {
      label: 'blend without an edge',
      kind: 'blend',
      source: sprite('replace-full', 200, 200, IDENTITY, 'red', (ctx) =>
        ctx.fillRect(0, 0, 200, 200),
      ),
    },
  ]
  for (const r of refusals) {
    await withFixture([background(), r.source], async (posts) => {
      const count = useDocumentStore().sprites.value.length
      const submission = await useJobsStore().submitReplace(r.source.id, PARAMS, r.kind)
      await flush()
      check(`${r.label}: refused`, !submission.submitted, submission.submitted, false)
      check(`${r.label}: nothing posted`, posts.length === 0, posts.length, 0)
      const after = useDocumentStore().sprites.value.length
      check(`${r.label}: no sprite added`, after === count, after, count)
    })
  }

  return results
}
