// src/testgfx/smoke.ts
//
// Dev-only smoke probe for the in-page test harness — no GPU backend needed.
// It builds a synthetic two-sprite document, encodes it into a real CDPJ
// fixture blob through the app's own project encoder, then runs the full
// `runCase` flow against it with the backend transport stubbed (fetch +
// WebSocket, same technique as the selfchecks) and the fake job stream
// driven to completion. Verifies: fixture decode → project load → target
// resolution → wire-image derivation → real store submit → completion
// watch → result-sprite resolution → artifact set + grid composition for a
// redraw run, plus the target-resolution error listing.
//
// NOT a runnable unit test — this repo has no test runner. Type-checked by
// `pnpm typecheck`; run manually in a browser against the Vite dev server:
//   const m = await import('/src/testgfx/smoke.ts')
//   await m.runTestgfxSmokeCheck()
//
// It restores the previous document, command stack and generation params
// afterwards; the undo history of the host session is not preserved.

import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { computeDims } from '@/backend/sizes'
import { encodeDocument } from '@/project/codec'
import { jsonResponse, stubFetch } from '@/selfchecks/backend.spec'
import { FakeWebSocket, stubWebSocket } from '@/selfchecks/jobs.spec'
import type { CheckResult } from '@/selfchecks/sizes.spec'
import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import {
  type CanvasSprite,
  type Document,
  type DocumentId,
  type SpriteId,
  type RasterSurface,
} from '@/types/canvas'
import { runCase } from './harness'
import type { CaseDefinition } from './types'

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fillSurface(surface: RasterSurface, color: string): void {
  surface.ctx.fillStyle = color
  surface.ctx.fillRect(0, 0, surface.width, surface.height)
}

function makeSprite(id: string, name: string, eraseRegion: boolean): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(512, 512)
  fillSurface(triplet.content, '#4f8cff')
  triplet.content.ctx.fillStyle = '#ff7a59'
  triplet.content.ctx.fillRect(64, 64, 200, 200)
  if (eraseRegion) {
    // Erase an alpha region from the mask.
    triplet.mask.ctx.globalCompositeOperation = 'destination-out'
    triplet.mask.ctx.fillStyle = 'rgba(0, 0, 0, 1)'
    triplet.mask.ctx.fillRect(192, 192, 128, 128)
    triplet.mask.ctx.globalCompositeOperation = 'source-over'
    triplet.mask.markDirty()
  }
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

function buildFixtureDocument(): Document {
  return {
    id: 'doc-testgfx-smoke' as DocumentId,
    name: 'Testgfx smoke',
    sprites: [
      makeSprite('smoke-bg', 'Background', false),
      makeSprite('smoke-scratch', 'Scratch target', true),
    ],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 1024,
      canvasHeight: 1024,
    },
  }
}

/** A real, decodable PNG for the fake stream's final frame (0x01 kind). */
async function makeFinalFramePng(): Promise<ArrayBuffer> {
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  ctx.fillStyle = '#22aa44'
  ctx.fillRect(0, 0, 64, 64)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'),
  )
  return blob.arrayBuffer()
}

/** Stub the job transport for one run: POST /jobs answers a fixed job id,
 *  the fake WS is driven open → done → final PNG frame. */
function stubJobTransport(jobId: string, finalPng: ArrayBuffer): () => void {
  const restoreFetch = stubFetch((url, init) => {
    if (url.endsWith('/jobs') && init?.method === 'POST')
      return jsonResponse(200, { job_id: jobId })
    // The completion handler fires a fire-and-forget auto-caption — answer
    // it so no stray error toast lands after the run.
    if (url.endsWith('/caption')) return jsonResponse(200, { caption: 'smoke caption' })
    if (url.endsWith('/describe')) return jsonResponse(200, { answer: 'smoke answer' })
    throw new TypeError(`unexpected fetch during smoke run: ${url}`)
  })
  const restoreWs = stubWebSocket()
  void (async () => {
    // Wait for the store's submitJob to open its stream, then serve a
    // terminal sequence: done meta + final PNG frame.
    const deadline = Date.now() + 5000
    while (FakeWebSocket.instances.length === 0 && Date.now() < deadline) await wait(25)
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
    if (!ws) return
    await wait(50)
    ws.serverOpen()
    ws.serverText({
      type: 'done',
      token_counts: { prompt: { clip_l: 3, clip_bigg: 4 }, negative: { clip_l: 0, clip_bigg: 0 } },
      step_seconds: [0.1],
    })
    const frame = new Uint8Array(finalPng.byteLength + 1)
    frame[0] = 0x01
    frame.set(new Uint8Array(finalPng), 1)
    ws.onmessage?.({ data: frame.buffer })
  })()
  return () => {
    restoreWs()
    restoreFetch()
  }
}

function caseFor(name: string, target: CaseDefinition['target'], seed: number): CaseDefinition {
  return {
    name,
    fixture: '<synthetic smoke fixture>',
    op: 'redraw',
    target,
    params: {
      prompt: 'an oil painting of the same scene',
      seed,
      seedMode: 'fixed',
      model: 'smoke-model',
    },
  }
}

function makeChecks() {
  const results: CheckResult[] = []
  return {
    check(name: string, pass: boolean, actual: string, expected: string): void {
      results.push({ name, pass, actual, expected })
    },
    async checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
      try {
        await fn()
        results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
      } catch (error) {
        results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
      }
    },
    results,
  }
}

async function expectTrue(condition: boolean, label: string): Promise<void> {
  if (!condition) throw new Error(label)
}

export async function runTestgfxSmokeCheck(): Promise<CheckResult[]> {
  const { checkAsync, results } = makeChecks()

  const doc = useDocumentStore()
  const previousDocument = doc.document.value
  const prefs = useUiPrefs()
  const previousParams = prefs.lastGenerationParams.value

  try {
    // Encode the synthetic fixture through the app's real project encoder —
    // a genuine CDPJ webp, exactly like a ⌘S save.
    const fixtureBlob = await encodeDocument(buildFixtureDocument())
    const fixtureBytes = await fixtureBlob.arrayBuffer()
    const expectedExtract = computeDims(512, 512)

    // Target-resolution failure must throw with the available-sprites listing.
    await checkAsync('unresolvable target fails with a sprite listing', async () => {
      try {
        await runCase(caseFor('smoke-bad-target', { name: 'does-not-exist' }, 1), fixtureBytes)
        throw new Error('runCase resolved a missing target without throwing')
      } catch (error) {
        const message = throwMessage(error)
        expectTrue(
          message.includes('no sprite named') && message.includes('smoke-scratch'),
          `unexpected error: ${message}`,
        )
      }
    })

    // Redraw run: new stacked sprite, no mask file.
    await checkAsync('redraw run completes', async () => {
      const finalPng = await makeFinalFramePng()
      const restore = stubJobTransport('smoke-job-redraw', finalPng)
      try {
        const result = await runCase(
          caseFor('smoke-redraw', { name: 'Background' }, 7),
          fixtureBytes,
        )
        await expectTrue(
          result.meta.completion === 'completed',
          `completion=${result.meta.completion} error=${result.meta.error ?? 'none'}`,
        )
        await expectTrue(result.meta.seed === 7, `seed=${result.meta.seed}`)
        await expectTrue(
          result.meta.resultSpriteId !== null && result.meta.resultSpriteId !== 'smoke-bg',
          `resultSpriteId=${result.meta.resultSpriteId} (expected a new stacked sprite)`,
        )
        await expectTrue(
          !('mask.png' in result.files),
          `redraw must not emit a mask file: ${Object.keys(result.files).join(',')}`,
        )
        await expectTrue(
          Object.keys(result.files).length === 5,
          `files=${Object.keys(result.files).join(',')}`,
        )
        const dims = result.meta.extractDims
        await expectTrue(
          dims !== null &&
            dims.width === expectedExtract.width &&
            dims.height === expectedExtract.height,
          `extractDims=${JSON.stringify(dims)} expected=${JSON.stringify(expectedExtract)}`,
        )
        await expectTrue(result.gridPng.startsWith('iVBORw0KGgo'), 'gridPng is not a base64 PNG')
      } finally {
        restore()
      }
    })
  } finally {
    doc.replaceDocument(previousDocument)
    useCommandStack().clear()
    prefs.lastGenerationParams.value = previousParams
  }

  logResults('testgfx-smoke', results)
  return results
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}
