// src/selfchecks/backend.spec.ts
//
// Self-check fixtures for the backend transport base + the fixed schedule.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `runBackendBaseSelfCheck` stubs `globalThis.fetch` — no backend needs to
// be running.

import {
  BackendError,
  backendBaseUrl,
  deleteModel,
  fetchJson,
  getCatalog,
  getHealth,
  getModels,
  installCatalogEntry,
  verifyCatalogEntry,
} from '@/backend/base'
import type {
  CatalogEntry,
  CatalogInfo,
  HealthInfo,
  ModelInfo,
  ModelsInfo,
  SizeContractInfo,
  SupportAssetStatus,
} from '@/backend/base'
import { schedule } from '@/backend/quality'
import type { CheckResult } from './sizes.spec'

// Shared fetch stubbing helpers (also reused by jobs.spec.ts).
export function stubFetch(
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return Promise.resolve(respond(url, init)) as Promise<Response>
  }
  return () => {
    globalThis.fetch = original
  }
}

export function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response
}

async function baseFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  // Dev base URL on the page's own host (the selfcheck page runs on the dev
  // server, which may be opened from a LAN host) at the configured port.
  const DEV_BASE = `http://${window.location.hostname}:${import.meta.env.VITE_BACKEND_PORT || '8788'}`
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }
  const restore = stubFetch((url) => {
    if (url.endsWith('/jobs/ok')) return jsonResponse(200, { value: 42 })
    if (url.endsWith('/jobs/envelope'))
      return jsonResponse(409, {
        error: { code: 'job_active', message: 'a job is running', details: { job_id: 'j1' } },
      })
    if (url.endsWith('/jobs/nonjson')) return jsonResponse(500, 'boom')
    if (url.endsWith('/jobs/badbody'))
      return {
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token')),
      } as Response
    throw new TypeError('network down')
  })
  try {
    const ok = await fetchJson<{ value: number }>('/jobs/ok')
    check('fetchJson returns the parsed body', ok.value === 42, String(ok.value), '42')

    try {
      await fetchJson('/jobs/envelope')
      check('error envelope → typed BackendError', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'error envelope → typed BackendError',
        err instanceof BackendError &&
          err.code === 'job_active' &&
          err.message === 'a job is running' &&
          err.details['job_id'] === 'j1',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}, details=${JSON.stringify((err as BackendError).details)}`,
        'code=job_active, details={"job_id":"j1"}',
      )
    }

    try {
      await fetchJson('/jobs/nonjson')
      check('non-JSON error body → generic http error', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'non-JSON error body → generic http error',
        err instanceof BackendError && err.code === 'http',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=http',
      )
    }

    try {
      await fetchJson('/jobs/badbody')
      check('non-JSON success body → typed error', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'non-JSON success body → typed error',
        err instanceof BackendError && err.code === 'http',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=http',
      )
    }

    try {
      await fetchJson('/jobs/network')
      check('fetch rejection → network error', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'fetch rejection → network error',
        err instanceof BackendError && err.code === 'network',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=network',
      )
    }

    const verifyUrl = await capturedRequest(() => verifyCatalogEntry('SDXL/cat entry'))
    check(
      'verify path encodes the catalog id',
      verifyUrl === `GET ${DEV_BASE}/models/catalog/SDXL%2Fcat%20entry`,
      verifyUrl,
      `GET ${DEV_BASE}/models/catalog/SDXL%2Fcat%20entry`,
    )
    const installRequest = await capturedRequest(() => installCatalogEntry('x'))
    check(
      'install is a POST to the install route',
      installRequest === `POST ${DEV_BASE}/models/catalog/x/install`,
      installRequest,
      `POST ${DEV_BASE}/models/catalog/x/install`,
    )
    const searchRequest = await capturedRequest(() =>
      getCatalog({ search: 'juggernaut xl', cursor: 'tok/en+ 1' }),
    )
    check(
      'catalog search/cursor params are encoded on the query',
      searchRequest === `GET ${DEV_BASE}/models/catalog?search=juggernaut+xl&cursor=tok%2Fen%2B+1`,
      searchRequest,
      `GET ${DEV_BASE}/models/catalog?search=juggernaut+xl&cursor=tok%2Fen%2B+1`,
    )
    const plainCatalogRequest = await capturedRequest(() => getCatalog())
    check(
      'plain catalog request has no query string',
      plainCatalogRequest === `GET ${DEV_BASE}/models/catalog`,
      plainCatalogRequest,
      `GET ${DEV_BASE}/models/catalog`,
    )
    const deleteRequest = await capturedRequest(() => deleteModel('SDXL/cat entry'))
    check(
      'delete is a DELETE to the model route with the encoded id',
      deleteRequest === `DELETE ${DEV_BASE}/models/SDXL%2Fcat%20entry`,
      deleteRequest,
      `DELETE ${DEV_BASE}/models/SDXL%2Fcat%20entry`,
    )

    // Dev URL resolution: no VITE_BACKEND_URL override in the dev server, so
    // the base pins the default port on the page's own host (which may be a
    // LAN host when the dev server is opened from another machine).
    check('dev backend base URL', backendBaseUrl() === DEV_BASE, backendBaseUrl(), DEV_BASE)

    // REST helpers parse the typed response shapes (schemas.py mirrors).
    const restoreRest = stubFetch((url) => {
      if (url.endsWith('/health'))
        return jsonResponse(200, {
          status: 'ok',
          version: '0.1.0',
          device: 'cpu',
          loaded_models: [],
          active_job: null,
        })
      if (url.endsWith('/models') && !url.includes('catalog'))
        return jsonResponse(200, {
          models: [
            {
              id: 'SDXL/cyberrealistic_v120.safetensors',
              filename: 'cyberrealistic_v120.safetensors',
              path: '/models/SDXL/cyberrealistic_v120.safetensors',
              source: 'models_root',
              size_bytes: 6911003543,
              architecture: 'sdxl',
              sha256: null,
            },
          ],
          installed_catalog_ids: [],
          support_assets: {
            dmd2_lora: { status: 'ready', size_bytes: 42, error: null },
            taesd_decoder: { status: 'ready', size_bytes: 43, error: null },
            vlm: { status: 'downloading', size_bytes: null, error: null },
            clip_tokenizers: { status: 'missing', size_bytes: null, error: null },
            asr: { status: 'ready', size_bytes: 44, error: null },
          },
          disk_usage: {
            checkpoints_bytes: 6911003543,
            support_bytes: 85,
            total_bytes: 6911003628,
          },
          models_root: '/models',
          checkpoint_lru_cap: 2,
          size_contract: { alignment: 64, min_area_mp: 0.2, max_area_mp: 5 },
        })
      if (url.endsWith('/models/catalog'))
        return jsonResponse(200, {
          entries: [
            {
              id: 'cyberrealistic-v120',
              title: 'CyberRealistic v12.0',
              repo_id: 'stablediffusionapi/cyberrealistic',
              filename: 'cyberrealistic_v120.safetensors',
              layout: 'single_file',
              size_bytes: 6911003543,
              sha256: null,
              downloads: 12345,
              flagged: [],
              bundled: true,
              notes: '',
            },
          ],
          source: 'snapshot',
          note: '',
          next_cursor: 'eyJqIjoxfQ%3D%3D',
        })
      return jsonResponse(404, { error: { code: 'model_not_found', message: 'unknown' } })
    })
    try {
      const health: HealthInfo = await getHealth()
      check(
        'getHealth parses HealthInfo',
        health.status === 'ok' && health.active_job === null && health.version === '0.1.0',
        JSON.stringify(health),
        '{"status":"ok","version":"0.1.0","device":"cpu","loaded_models":[],"active_job":null}',
      )
      const models: ModelsInfo = await getModels()
      const firstModel: ModelInfo | undefined = models.models[0]
      const contract: SizeContractInfo = models.size_contract
      const support: SupportAssetStatus = models.support_assets
      check(
        'getModels parses ModelsInfo',
        contract.alignment === 64 &&
          support.dmd2_lora.status === 'ready' &&
          support.vlm.status === 'downloading' &&
          models.disk_usage.total_bytes === 6911003628 &&
          models.checkpoint_lru_cap === 2 &&
          firstModel !== undefined &&
          firstModel.architecture === 'sdxl',
        JSON.stringify(contract),
        '{"alignment":64,"min_area_mp":0.2,"max_area_mp":5}',
      )
      const catalog: CatalogInfo = await getCatalog()
      const firstEntry: CatalogEntry | undefined = catalog.entries[0]
      check(
        'getCatalog parses CatalogInfo',
        catalog.source === 'snapshot' &&
          firstEntry !== undefined &&
          firstEntry.id === 'cyberrealistic-v120' &&
          firstEntry.downloads === 12345 &&
          firstEntry.bundled,
        firstEntry === undefined ? 'no entry' : firstEntry.id,
        'cyberrealistic-v120',
      )
      check(
        'getCatalog parses next_cursor',
        catalog.next_cursor === 'eyJqIjoxfQ%3D%3D',
        String(catalog.next_cursor),
        'eyJqIjoxfQ%3D%3D',
      )
    } finally {
      restoreRest()
    }
  } finally {
    restore()
  }
  return results
}

async function capturedRequest(call: () => Promise<unknown>): Promise<string> {
  let captured = ''
  const restore = stubFetch((url, init) => {
    captured = `${init?.method ?? 'GET'} ${url}`
    return jsonResponse(200, {})
  })
  try {
    await call()
  } catch {
    // typed BackendError responses are fine — the URL capture is the fixture
  } finally {
    restore()
  }
  return captured
}

function qualityFixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  check(
    'fixed schedule = exponential@8, offset 20, slope 1',
    JSON.stringify(schedule) ===
      JSON.stringify({ kind: 'exponential', steps: 8, timestep_offset: 20, slope: 1 }),
    JSON.stringify(schedule),
    '{"kind":"exponential","steps":8,"timestep_offset":20,"slope":1}',
  )
  return results
}

export async function runBackendBaseSelfCheck(): Promise<CheckResult[]> {
  const results = await baseFixtures()
  logResults('backend-base', results)
  return results
}

export function runQualitySelfCheck(): CheckResult[] {
  const results = qualityFixtures()
  logResults('quality', results)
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
