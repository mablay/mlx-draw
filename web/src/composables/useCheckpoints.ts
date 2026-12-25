// composables/useCheckpoints.ts
//
// Checkpoint + catalog discovery over the backend's model surface
// (@doc docs/backend/model-management.md). `GET /models` is the local state —
// installed checkpoints (backend id, filename, architecture, size), which
// catalog entries are already installed, support-asset status (per asset:
// ready / downloading / failed / missing), disk usage, and the
// size-contract parameters. `GET /models/catalog` is the candidate list,
// fetched separately and asynchronously so a slow or offline network
// degrades gracefully — the local list always shows, and a failed catalog
// fetch keeps the last snapshot.
//
// The two lists stay separate: `localModels` is the installed-only picker
// set (the Generation panel dropdown and the Setup Check pick-model row
// are local-only), while `catalogCandidates` feeds the Models dialog,
// which owns install (verify → size-confirm → install → refresh via
// useModelsDialog) and delete.
//
// While a support asset or an image model is downloading, `GET /models` is
// polled every ~4 s so progress and statuses update without a manual
// refresh; polling stops when nothing is downloading. A failed request in
// between does not stop it.
//
// Architecture detection comes from the backend's classification, surfaced
// as an informational badge in the Models dialog (the backend serves SDXL
// base checkpoints only).

import { computed, ref, watch } from 'vue'
import {
  BackendError,
  getCatalog,
  getModels,
  type CatalogEntry,
  type CatalogInfo,
  type ModelsInfo,
} from '@/backend/base'

/** Architecture of an installed checkpoint; anything the backend cannot
 *  serve as SDXL base reports 'unknown'. */
export type CheckpointArch = 'sdxl' | 'unknown'

export interface CheckpointOption {
  /** Backend model id (models-root id or catalog id) — sent as `model`. */
  value: string
  label: string
  architecture: CheckpointArch
  sizeBytes: number
  /** Where the installed file lives (delete scope / UI badge). */
  source: 'models_root' | 'hf_cache'
}

// -- module-singleton state (same pattern as useDocumentStore) ---------------

const modelsInfo = ref<ModelsInfo | null>(null)
const catalogInfo = ref<CatalogInfo | null>(null)
/** Catalog fetch failure message; null after a successful fetch. */
const catalogError = ref<string | null>(null)
/** Active catalog search term ('' = unsearched default page). */
const catalogSearch = ref('')

let localInflight: Promise<void> | null = null
let catalogInflight: Promise<void> | null = null
/**
 * Sequence token for catalog requests: each new request (default load,
 * search, load-more) bumps it and a response that resolves late is
 * dropped, so a stale page never overwrites a newer one.
 */
let catalogSeq = 0

// -- download poll (~4 s) -----------------------------------

const POLL_INTERVAL_MS = 4000
let pollTimer: ReturnType<typeof setInterval> | null = null

function syncPolling(): void {
  const info = modelsInfo.value
  if (info === null) return
  const downloading =
    info.install?.status === 'downloading' ||
    Object.values(info.support_assets).some((asset) => asset.status === 'downloading')
  if (downloading && pollTimer === null) {
    pollTimer = setInterval(() => {
      void loadLocal()
    }, POLL_INTERVAL_MS)
  } else if (!downloading && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}
watch(modelsInfo, syncPolling, { immediate: true })

function asArch(value: string | undefined): CheckpointArch {
  return value === 'sdxl' ? 'sdxl' : 'unknown'
}

/** "cyberrealistic_v120.safetensors" → "cyberrealistic_v120". */
function labelFor(filename: string, id: string): string {
  const base = filename.split('/').pop() ?? filename
  return base.replace(/\.safetensors$/i, '') || id
}

async function loadLocal(): Promise<void> {
  try {
    modelsInfo.value = await getModels()
  } catch {
    modelsInfo.value = null // consumers degrade to 'unknown'; refresh() retries
  }
}

async function loadCatalog(): Promise<void> {
  const seq = ++catalogSeq
  try {
    const info = await getCatalog()
    if (seq !== catalogSeq) return // a newer search/load-more superseded us
    catalogInfo.value = info
    catalogSearch.value = ''
    catalogError.value = null
  } catch (err) {
    if (seq !== catalogSeq) return
    if (catalogInfo.value === null) {
      catalogError.value =
        err instanceof BackendError ? err.message : 'catalog unavailable (offline?)'
    }
  }
}

/**
 * Replace the candidate list with live Hub search results (page 1). An
 * empty term falls back to the default cached page. Install ids are the
 * same slugs, so install/verify flow is untouched.
 */
async function searchCatalog(term: string): Promise<void> {
  const trimmed = term.trim()
  catalogSearch.value = trimmed
  const seq = ++catalogSeq
  if (trimmed === '') {
    catalogInflight = loadCatalog()
    await catalogInflight
    return
  }
  try {
    const info = await getCatalog({ search: trimmed })
    if (seq !== catalogSeq) return
    catalogInfo.value = info
    catalogError.value = null
  } catch (err) {
    if (seq !== catalogSeq) return
    catalogError.value = err instanceof BackendError ? err.message : 'catalog search failed'
  }
}

/** Append the next page (search results or the default list) via the cursor. */
async function loadMoreCatalog(): Promise<void> {
  const current = catalogInfo.value
  const cursor = current?.next_cursor ?? null
  if (current === null || cursor === null) return
  const seq = ++catalogSeq
  const search = catalogSearch.value
  try {
    const info = await getCatalog(search ? { search, cursor } : { cursor })
    if (seq !== catalogSeq) return
    const seen = new Set(current.entries.map((e) => e.id))
    catalogInfo.value = {
      ...info,
      entries: [...current.entries, ...info.entries.filter((e) => !seen.has(e.id))],
    }
    catalogError.value = null
  } catch {
    // Keep the current page and its cursor — the user can retry Load more.
  }
}

/** Installed checkpoints only (models-root files + installed catalog entries). */
const localModels = computed<CheckpointOption[]>(() => {
  const options: CheckpointOption[] = (modelsInfo.value?.models ?? []).map((m) => ({
    value: m.id,
    label: labelFor(m.filename, m.id),
    architecture: asArch(m.architecture),
    sizeBytes: m.size_bytes,
    source: m.source === 'hf_cache' ? 'hf_cache' : 'models_root',
  }))
  options.sort((a, b) => a.label.localeCompare(b.label))
  return options
})

/** Not-installed catalog entries — install candidates for the Models dialog. */
const catalogCandidates = computed<CatalogEntry[]>(() => {
  const installedIds = new Set(modelsInfo.value?.installed_catalog_ids ?? [])
  return (catalogInfo.value?.entries ?? []).filter((e) => !installedIds.has(e.id))
})

/** Cursor of the current catalog page; null = no more pages. */
const catalogNextCursor = computed<string | null>(() => catalogInfo.value?.next_cursor ?? null)

export function useCheckpoints() {
  if (!localInflight) localInflight = loadLocal()
  if (!catalogInflight) catalogInflight = loadCatalog()

  async function refresh(): Promise<void> {
    // Refresh resets to the un-searched page 1; loadCatalog clears the term.
    localInflight = loadLocal()
    catalogInflight = loadCatalog()
    await Promise.all([localInflight, catalogInflight])
  }

  async function refreshLocal(): Promise<void> {
    localInflight = loadLocal()
    await localInflight
  }

  function findOption(id: string): CheckpointOption | undefined {
    return localModels.value.find((o) => o.value === id)
  }

  function isInstalled(id: string): boolean {
    if ((modelsInfo.value?.models ?? []).some((m) => m.id === id)) return true
    return (modelsInfo.value?.installed_catalog_ids ?? []).includes(id)
  }

  return {
    localModels,
    catalogCandidates,
    catalogSearch,
    catalogNextCursor,
    modelsInfo,
    catalogInfo,
    catalogError,
    ready: localInflight,
    refresh,
    refreshLocal,
    searchCatalog,
    loadMoreCatalog,
    findOption,
    isInstalled,
  }
}
