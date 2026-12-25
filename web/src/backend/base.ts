// backend/base.ts
//
// Backend transport base: URL resolution, two fetch helpers (`fetchJson`
// and its binary twin `fetchBlob`), and the typed REST surface (health +
// model management). The backend answers every error with the
// self-explanatory `{error: {code, message, details}}` envelope — both
// helpers parse it into a typed `BackendError` so callers switch on the
// stable code string, never on HTTP status text.
//
// URL resolution: an explicit `VITE_BACKEND_URL` wins; in dev the backend is
// reached on the page's own host at `VITE_BACKEND_PORT` (default 8788 — the
// Vite dev server may be opened from another LAN machine, so `localhost`
// would be wrong there); a production build is served same-origin with the
// backend.

export class BackendError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'BackendError'
    this.code = code
    this.details = details
  }
}

export function backendBaseUrl(): string {
  const configured = import.meta.env.VITE_BACKEND_URL
  if (typeof configured === 'string' && configured.length > 0) return configured
  if (import.meta.env.DEV) {
    // `window` is absent when the fixtures run under vite ssrLoadModule.
    const host = typeof window === 'undefined' ? 'localhost' : window.location.hostname
    const port = import.meta.env.VITE_BACKEND_PORT || '8788'
    return `http://${host}:${port}`
  }
  return window.location.origin
}

/** ws(s) scheme twin of `backendBaseUrl()` — the stream endpoints' base. */
export function backendWsBaseUrl(): string {
  return backendBaseUrl().replace(/^http/, 'ws')
}

async function errorFrom(res: Response): Promise<BackendError> {
  const fallback = new BackendError('http', `backend error: HTTP ${res.status}`, {
    status: res.status,
  })
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return fallback // non-JSON error body keeps the generic envelope
  }
  const error = (body as { error?: unknown } | null)?.error
  if (typeof error !== 'object' || error === null) return fallback
  const { code, message, details } = error as {
    code?: unknown
    message?: unknown
    details?: unknown
  }
  if (typeof code !== 'string' || typeof message !== 'string') return fallback
  return new BackendError(
    code,
    message,
    typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {},
  )
}

export async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(new URL(path, backendBaseUrl()), init)
  } catch {
    throw new BackendError('network', `backend unreachable at ${backendBaseUrl()}`)
  }
  if (!res.ok) throw await errorFrom(res)
  try {
    return (await res.json()) as T
  } catch {
    throw new BackendError('http', `backend returned a non-JSON body for ${path}`, {
      status: res.status,
    })
  }
}

/**
 * `fetchJson`'s twin for routes that answer a binary body (an image): the
 * same network and error-envelope handling, the body as a Blob.
 */
export async function fetchBlob(path: string, init?: RequestInit): Promise<Blob> {
  let res: Response
  try {
    res = await fetch(new URL(path, backendBaseUrl()), init)
  } catch {
    throw new BackendError('network', `backend unreachable at ${backendBaseUrl()}`)
  }
  if (!res.ok) throw await errorFrom(res)
  return res.blob()
}

// --- response types (mirror backend/mlxdraw_backend/api/schemas.py) ---------

export interface HealthInfo {
  status: string
  version: string
  device: string
  loaded_models: string[]
  active_job: string | null
}

export interface ModelInfo {
  id: string
  filename: string
  path: string
  source: string
  size_bytes: number
  architecture: string
  sha256: string | null
}

export interface SizeContractInfo {
  alignment: number
  min_area_mp: number
  max_area_mp: number
}

export type SupportAssetKey =
  | 'dmd2_lora'
  | 'taesd_decoder'
  | 'nsfw_detector'
  | 'vlm'
  | 'clip_tokenizers'
  | 'asr'
  | 'segmentation'
  | 'matting'
  | 'geometry'
  | 'lama'
  | 'controlnet'

export type SupportAssetState = 'ready' | 'downloading' | 'failed' | 'missing'

export interface SupportAssetInfo {
  status: SupportAssetState
  /** Cached size when present; null while absent/in flight. */
  size_bytes: number | null
  /** Bootstrapper failure message; null unless status is 'failed'. */
  error: string | null
}

export type SupportAssetStatus = Record<SupportAssetKey, SupportAssetInfo>

export type FeatureKey = 'captions' | 'voice' | 'replace' | 'turn3d'

/** One opt-in feature: the status of the model it needs. */
export interface FeatureInfo {
  asset: SupportAssetKey
  status: SupportAssetState
  /** Size of the whole download. */
  download_bytes: number
  /** Progress; 0 unless status is 'downloading'. */
  downloaded_bytes: number
  error: string | null
}

export interface DiskUsageInfo {
  checkpoints_bytes: number
  support_bytes: number
  total_bytes: number
}

/** The image model being installed, or the last install that failed. */
export interface ModelInstallInfo {
  id: string
  title: string
  status: 'downloading' | 'failed'
  /** Null until the size is known. */
  download_bytes: number | null
  downloaded_bytes: number
  error: string | null
}

export interface ModelsInfo {
  models: ModelInfo[]
  installed_catalog_ids: string[]
  install?: ModelInstallInfo | null
  support_assets: SupportAssetStatus
  features: Partial<Record<FeatureKey, FeatureInfo>>
  disk_usage: DiskUsageInfo
  models_root: string
  checkpoint_lru_cap: number
  size_contract: SizeContractInfo
}

export interface CatalogEntry {
  id: string
  title: string
  repo_id: string
  filename: string | null
  layout: string
  size_bytes: number | null
  sha256: string | null
  /** Hub downloads last month at listing time; null for bundled entries. */
  downloads: number | null
  flagged: string[]
  bundled: boolean
  notes: string
}

export interface CatalogInfo {
  entries: CatalogEntry[]
  source: string
  note: string
  /** Opaque Hub pagination token; null = last page (or not paged). */
  next_cursor: string | null
}

export interface VerificationInfo {
  id: string
  repo_id: string
  layout: string
  architecture: string
  embedded_lora_keys: number
  embedded_embedding_keys: number
  content_hash: string | null
  size_bytes: number | null
  flagged: string[]
}

export interface InstallInfo {
  id: string
  /** True when the model was already there; false when its download started. */
  installed: boolean
}

export interface DeleteModelInfo {
  id: string
  freed_bytes: number
}

// --- REST helpers ------------------------------------------------------------

export function getHealth(): Promise<HealthInfo> {
  return fetchJson('/health')
}

export function getModels(): Promise<ModelsInfo> {
  return fetchJson('/models')
}

export function getCatalog(params?: { search?: string; cursor?: string }): Promise<CatalogInfo> {
  const query = new URLSearchParams()
  if (params?.search) query.set('search', params.search)
  if (params?.cursor) query.set('cursor', params.cursor)
  const qs = query.toString()
  return fetchJson(`/models/catalog${qs ? `?${qs}` : ''}`)
}

export function verifyCatalogEntry(id: string): Promise<VerificationInfo> {
  return fetchJson(`/models/catalog/${encodeURIComponent(id)}`)
}

/** Start an install; answers before the download finishes. */
export function installCatalogEntry(id: string): Promise<InstallInfo> {
  return fetchJson(`/models/catalog/${encodeURIComponent(id)}/install`, { method: 'POST' })
}

/** Start the downloads the features need; answers before they finish. */
export function enableFeatures(features: FeatureKey[]): Promise<Pick<ModelsInfo, 'features'>> {
  return fetchJson('/features/enable', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ features }),
  })
}

export function deleteModel(id: string): Promise<DeleteModelInfo> {
  return fetchJson(`/models/${encodeURIComponent(id)}`, { method: 'DELETE' })
}
