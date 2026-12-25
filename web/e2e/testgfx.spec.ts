// e2e/testgfx.spec.ts
//
// Playwright runner for the fixture-based redraw test harness.
// Iterates the case registry serially (the backend is single-flight), loads
// each fixture through the real app via the in-page harness, intercepts
// POST /jobs to record the invocation exactly as sent, and writes one
// artifact folder per run (grid + individual PNGs + manifest).
//
// The intercepted extract blob is byte-compared against the
// harness-derived files: the harness re-derives the wire images with the
// same functions and PNG encoder the store uses at submit, so any mismatch
// means the derivation no longer matches what actually went over the wire.
//
// Pass/fail is visual only — a case passes when the job completes without
// error; grid.png in the artifact folder is the deliverable for eyeballing.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type Route } from '@playwright/test'
import { CASES } from '../src/testgfx/cases'
import type { RunResult } from '../src/testgfx/types'

const backendUrl = process.env.MLXDRAW_BACKEND_URL ?? 'http://127.0.0.1:8788'

// Paths are resolved from the invocation cwd (`pnpm -C web test:gfx` runs
// with web/ as the working directory).
const fixturesDir = path.resolve(process.cwd(), 'test-gfx', 'fixtures')
const artifactsDir = path.resolve(process.cwd(), 'test-gfx', 'artifacts')

test.describe('preflight', () => {
  test('web dev server is running', async ({ request }) => {
    const response = await request.get('/')
    expect(response.ok(), 'web dev server unreachable — start it with `pnpm dev`').toBeTruthy()
  })

  test('backend is running', async ({ request }) => {
    const response = await request.get(`${backendUrl}/health`)
    expect(
      response.ok(),
      `backend unreachable at ${backendUrl} — start it with \`pnpm serve\``,
    ).toBeTruthy()
  })
})

/** One parsed part of the POST /jobs multipart body: field name → raw bytes. */
function parseMultipart(body: Buffer, contentType: string): Map<string, Buffer> {
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1]
  if (!boundary) throw new Error(`POST /jobs body is not multipart: ${contentType}`)
  const delimiter = Buffer.from(`--${boundary}`)
  const parts = new Map<string, Buffer>()
  let start = body.indexOf(delimiter)
  while (start !== -1) {
    const headEnd = body.indexOf('\r\n\r\n', start)
    if (headEnd === -1) break
    const headers = body.slice(start, headEnd).toString('utf8')
    const name = /name="([^"]*)"/.exec(headers)?.[1] ?? ''
    const next = body.indexOf(delimiter, headEnd)
    if (next === -1) break
    // Part value runs to the delimiter minus its preceding CRLF.
    parts.set(name, body.slice(headEnd + 4, next - 2))
    start = next
  }
  return parts
}

interface CapturedJob {
  params: string | null
  extract: Buffer | null
  mask: Buffer | null
  jobId: string | null
}

// `mask_png` is posted when the source's change mask is not a plain full
// rectangle (@doc docs/frontend/redraw-change-mask.md); the backend requires
// it at the extract's size.

/** Largest RGB difference (0–255) allowed where the change mask is 0:
 *  the backend pastes nothing there, so only encoding rounding remains. */
const KEPT_TOLERANCE = 2
/** Smallest mean RGB difference (0–255) over the fully set change-mask
 *  area: a fresh draw from noise moves pixels far more than this. */
const DRAWN_MIN_MEAN_DIFF = 8
/** Largest share of Expand's new area allowed near black: a transparent
 *  area sent as black makes the model continue black. */
const EXPAND_MAX_NEAR_BLACK_SHARE = 0.05

/** Width and height from a PNG's IHDR chunk. */
function pngSize(png: Buffer): [number, number] {
  return [png.readUInt32BE(16), png.readUInt32BE(20)]
}

/** Route handler for POST /jobs: capture the multipart parts and the
 *  answered job_id, then pass the request through to the real backend. */
function captureJobsRoute(captured: CapturedJob): (route: Route) => Promise<void> {
  return async (route) => {
    const request = route.request()
    if (request.method() !== 'POST') return void (await route.fallback())
    const body = request.postDataBuffer() ?? Buffer.alloc(0)
    const parts = parseMultipart(body, request.headers()['content-type'] ?? '')
    captured.params = parts.get('params')?.toString('utf8') ?? null
    captured.extract = parts.get('extract_png') ?? null
    captured.mask = parts.get('mask_png') ?? null
    const response = await route.fetch()
    try {
      const json = (await response.json()) as { job_id?: unknown }
      captured.jobId = typeof json.job_id === 'string' ? json.job_id : null
    } catch {
      // Non-JSON failure response — the job_id stays null and the
      // byte-compare assertions below report the submission as missing.
    }
    await route.fulfill({ response })
  }
}

test.describe('cases', () => {
  test.skip(CASES.length === 0, 'no cases registered — add one to the case registry (src/testgfx/cases/)')

  for (const caseDef of CASES) {
    test(`${caseDef.op}: ${caseDef.name}`, async ({ page }) => {
      let fixtureBase64: string
      try {
        fixtureBase64 = (await readFile(path.join(fixturesDir, caseDef.fixture))).toString('base64')
      } catch {
        test.skip(true, `fixture "${caseDef.fixture}" is not committed under test-gfx/fixtures/ yet`)
        return
      }

      const captured: CapturedJob = { params: null, extract: null, mask: null, jobId: null }
      await page.route('**/jobs', captureJobsRoute(captured))
      await page.goto('/')

      const result = (await page.evaluate(
        async ({ caseDef, fixtureBase64 }) => {
          // The specifier is built at runtime on purpose: the harness runs
          // in the page (Vite dev server), not in the Node-side test file.
          const specifier = '/src/testgfx/harness.ts'
          const harness = await import(specifier)
          return harness.runCaseFromBase64(caseDef, fixtureBase64) as Promise<RunResult>
        },
        { caseDef, fixtureBase64 },
      )) as RunResult

      // Artifacts land before any assertion — a failed byte-compare or a
      // failed job still leaves the full folder for inspection.
      const runDir = path.join(
        artifactsDir,
        caseDef.name,
        new Date().toISOString().replace(/[:.]/g, '-'),
      )
      await mkdir(runDir, { recursive: true })
      for (const [name, base64] of Object.entries(result.files)) {
        await writeFile(path.join(runDir, name), Buffer.from(base64, 'base64'))
      }
      const manifest = {
        ...result.meta,
        jobId: captured.jobId,
        paramsPosted:
          captured.params === null ? null : (JSON.parse(captured.params) satisfies object),
      }
      await writeFile(path.join(runDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

      expect(captured.params, 'POST /jobs was intercepted with a params part').not.toBeNull()
      expect(captured.jobId, 'POST /jobs answered with a job_id').not.toBeNull()

      const extractFile = Buffer.from(result.files['extract.png'] ?? '', 'base64')
      expect(
        captured.extract,
        'intercepted extract_png bytes must equal the harness-derived extract.png',
      ).toEqual(extractFile)

      if (captured.mask !== null) {
        expect(pngSize(captured.mask), 'mask_png has the extract size').toEqual(pngSize(extractFile))
      }

      // Replace and Blend build the whole change mask in the frontend and
      // always upload it (@doc docs/backend/replace.md).
      const maskFile = result.files['mask.png']
      if (result.meta.variant !== 'refine') {
        expect(
          captured.mask,
          'intercepted mask_png bytes must equal the harness-derived mask.png',
        ).toEqual(Buffer.from(maskFile ?? '', 'base64'))
        expect(JSON.parse(captured.params ?? '{}'), 'params carry the replace variant').toMatchObject({
          mode: 'redraw',
          variant: 'replace',
        })
      }

      expect(
        result.meta.completion,
        `job completed without error${result.meta.error ? ` — ${result.meta.error}` : ''}`,
      ).toBe('completed')

      const contract = result.meta.contract
      if (result.meta.variant !== 'refine') {
        expect(contract, 'the Replace and Blend pixel contract was measured').not.toBeNull()
        if (contract) {
          expect(contract.keptPixels, 'the crop keeps pixels outside the change mask').toBeGreaterThan(0)
          expect(contract.keptMaxDiff, 'pixels outside the change mask are unchanged').toBeLessThanOrEqual(
            KEPT_TOLERANCE,
          )
          expect(contract.drawnPixels, 'the change mask has a fully set area').toBeGreaterThan(0)
          // Expand's fully set area is the new area, sent as a smooth fill
          // that a plain continuation may match closely: its own checks
          // below replace the drawn-anew check.
          if (result.meta.variant !== 'expand') {
            expect(contract.drawnMeanDiff, 'the fully set area was drawn anew').toBeGreaterThanOrEqual(
              DRAWN_MIN_MEAN_DIFF,
            )
          }
        }
      }

      if (result.meta.variant === 'expand') {
        const measure = result.meta.expand
        expect(measure, 'the Expand result was measured').not.toBeNull()
        if (measure) {
          expect(measure.newAreaPixels, 'the frame adds a new area').toBeGreaterThan(0)
          expect(measure.nearBlackShare, 'the new area does not continue as a dark strip').toBeLessThan(
            EXPAND_MAX_NEAR_BLACK_SHARE,
          )
          expect(measure.framePixels, 'the window covers the frame').toBeGreaterThan(0)
          expect(measure.frameNonOpaquePixels, 'the result is opaque over the whole frame').toBe(0)
        }
      }
    })
  }
})
