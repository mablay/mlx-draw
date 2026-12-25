// src/selfchecks/segment.spec.ts
//
// Self-check fixtures for the entity-mask segmentation transport
// (`@/backend/segment`) — prompt-set client slice.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `fetch` is stubbed — no backend needs to be running, and the fixtures are
// Node-safe (runnable via vite ssrLoadModule).

import { segmentEntity } from '@/backend/segment'
import type { BackendError } from '@/backend/base'
import type { CheckResult } from './sizes.spec'
import { jsonResponse, stubFetch } from './backend.spec'

const RESULT_BODY = {
  width: 8,
  height: 6,
  coverage: 0.125,
  crop: { x: 1, y: 1, width: 6, height: 4 },
  mask_png: 'data:image/png;base64,BBBB',
  candidates: [
    {
      coverage: 0.05,
      score: 0.6,
      crop: { x: 2, y: 2, width: 3, height: 2 },
      mask_png: 'data:image/png;base64,AAAA',
    },
    {
      coverage: 0.125,
      score: 0.9,
      crop: { x: 1, y: 1, width: 6, height: 4 },
      mask_png: 'data:image/png;base64,BBBB',
    },
  ],
  chosen: 1,
}

function fakeImageBlob(): Blob {
  return new Blob([new Uint8Array([1])], { type: 'image/png' })
}

interface Recorded {
  url: string
  method: string
  form: FormData
}

function stubSegmentFetch(response: () => Response): {
  submitted: Recorded[]
  restore: () => void
} {
  const submitted: Recorded[] = []
  const restore = stubFetch((url, init) => {
    const form = init?.body
    submitted.push({
      url,
      method: init?.method ?? 'GET',
      form: form instanceof FormData ? form : new FormData(),
    })
    return response()
  })
  return { submitted, restore }
}

async function happyPathFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const { submitted, restore } = stubSegmentFetch(() => jsonResponse(200, RESULT_BODY))
  try {
    const result = await segmentEntity(fakeImageBlob(), [
      { x: 0.5, y: 0.5, label: 1 },
      { x: 0.25, y: 0.75, label: 0 },
    ])

    check(
      'segment is a multipart POST to /segment',
      submitted.length === 1 &&
        submitted.at(0)?.method === 'POST' &&
        submitted.at(0)?.url.endsWith('/segment') === true,
      submitted.map((s) => `${s.method} ${s.url}`).join(','),
      'POST …/segment',
    )
    const form = submitted.at(0)?.form ?? new FormData()
    const params = JSON.parse(String(form.get('params'))) as {
      points?: Array<{ x: number; y: number; label: number }>
    }
    check(
      'params carry the full points array, normalized, with labels',
      Array.isArray(params.points) &&
        params.points.length === 2 &&
        params.points[0]?.x === 0.5 &&
        params.points[0]?.y === 0.5 &&
        params.points[0]?.label === 1 &&
        params.points[1]?.x === 0.25 &&
        params.points[1]?.y === 0.75 &&
        params.points[1]?.label === 0 &&
        !('x' in params) &&
        !('y' in params),
      JSON.stringify(params),
      '{"points":[{x,y,label},{x,y,label}]}',
    )
    check(
      'first_candidate is omitted when not set',
      !('first_candidate' in params),
      JSON.stringify(params),
      'no first_candidate key',
    )
    await segmentEntity(fakeImageBlob(), [{ x: 0.5, y: 0.5, label: 1 }], { firstCandidate: 0 })
    const withChoice = JSON.parse(String(submitted.at(1)?.form.get('params'))) as {
      first_candidate?: number
    }
    check(
      'first_candidate is sent when set, including index 0',
      withChoice.first_candidate === 0,
      JSON.stringify(withChoice),
      'first_candidate: 0',
    )
    await segmentEntity(fakeImageBlob(), [{ x: 0.5, y: 0.5, label: 1 }], { matte: true })
    const withMatte = JSON.parse(String(submitted.at(2)?.form.get('params'))) as {
      matte?: boolean
    }
    check(
      'matte is sent only when requested',
      withMatte.matte === true && !('matte' in params),
      JSON.stringify(withMatte),
      'matte: true, absent by default',
    )
    check(
      'the image blob rides the multipart form',
      form.get('image') instanceof Blob,
      String(form.get('image')?.constructor.name),
      'Blob',
    )
    check(
      'the response maps to the typed result',
      result.width === 8 &&
        result.height === 6 &&
        result.coverage === 0.125 &&
        result.crop.x === 1 &&
        result.crop.width === 6 &&
        result.maskPng === RESULT_BODY.mask_png,
      JSON.stringify(result),
      'width/height/coverage/crop/maskPng',
    )
    check(
      'the candidate list and the chosen index are parsed',
      result.chosen === 1 &&
        result.candidates.length === 2 &&
        result.candidates[0]?.score === 0.6 &&
        result.candidates[0]?.crop.width === 3 &&
        result.candidates[1]?.maskPng === result.maskPng,
      JSON.stringify(result.candidates.map((c) => c.score)),
      'two candidates, chosen=1',
    )
  } finally {
    restore()
  }
  return results
}

async function failureFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  async function capture(run: () => Promise<unknown>): Promise<BackendError | undefined> {
    try {
      await run()
      return undefined
    } catch (err) {
      return err as BackendError
    }
  }

  // Typed 422 invalid_params envelope.
  {
    const { restore } = stubSegmentFetch(() =>
      jsonResponse(422, { error: { code: 'invalid_params', message: 'bad points' } }),
    )
    const err = await capture(() => segmentEntity(fakeImageBlob(), [{ x: 0.5, y: 0.5, label: 1 }]))
    restore()
    check(
      '422 invalid_params → typed BackendError',
      err?.code === 'invalid_params' && err.message === 'bad points',
      err?.code ?? 'no error',
      'invalid_params',
    )
  }

  // Typed 503 envelope.
  {
    const { restore } = stubSegmentFetch(() =>
      jsonResponse(503, {
        error: { code: 'segmentation_unavailable', message: 'load failed' },
      }),
    )
    const err = await capture(() => segmentEntity(fakeImageBlob(), [{ x: 0.5, y: 0.5, label: 1 }]))
    restore()
    check(
      '503 segmentation_unavailable → typed BackendError',
      err?.code === 'segmentation_unavailable',
      err?.code ?? 'no error',
      'segmentation_unavailable',
    )
  }

  // Schema mismatch → 'schema'.
  {
    const { restore } = stubSegmentFetch(() => jsonResponse(200, { width: 8, coverage: 0.1 }))
    const err = await capture(() => segmentEntity(fakeImageBlob(), [{ x: 0.5, y: 0.5, label: 1 }]))
    restore()
    check(
      'schema mismatch → typed schema BackendError',
      err?.code === 'schema',
      err?.code ?? 'no error',
      'schema',
    )
  }

  return results
}

export async function runSegmentSelfCheck(): Promise<CheckResult[]> {
  const results = [...(await happyPathFixtures()), ...(await failureFixtures())]
  logResults('segment', results)
  return results
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} fixtures pass`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}
