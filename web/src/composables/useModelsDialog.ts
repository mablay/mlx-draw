// composables/useModelsDialog.ts
//
// Models dialog state (@doc docs/frontend/models-dialog.md): module-singleton
// open flag, install / delete actions, and a per-entry verification detail
// cache. Installing happens only here — the Generation panel dropdown and
// the Setup Check pick-model row are local-only and steer to this dialog.
//
// Install flow (moved here from the old picker flow): verify the not-yet-
// installed catalog entry (one ranged header GET — size, flagged keywords,
// embedded LoRA/embedding counts), ask for a size confirmation, start the
// install. The backend downloads in the background and reports the progress
// with the local model state; the end of an install, good or bad, is
// announced as a toast wherever the user is by then.
//
// Delete flow: the destructive confirm (useConfirmStore) guards the call;
// only HF-cache-installed catalog checkpoints are deletable, and the
// backend answers with the freed bytes, surfaced as a toast.

import { computed, reactive, ref, watch } from 'vue'
import {
  BackendError,
  deleteModel,
  installCatalogEntry,
  verifyCatalogEntry,
  type CatalogEntry,
  type VerificationInfo,
} from '@/backend/base'
import { useCheckpoints } from './useCheckpoints'
import { useConfirmStore } from './useConfirmStore'
import { useToastStore } from './useToastStore'
import { useUiPrefs } from './useUiPrefs'

/** Debounce for the catalog search input (ms). */
const SEARCH_DEBOUNCE_MS = 300

export const SUPPORT_ASSET_LABELS: Record<string, string> = {
  dmd2_lora: 'DMD2 LoRA',
  taesd_decoder: 'TAESD decoder',
  nsfw_detector: 'NSFW detector (SFW mode)',
  vlm: 'VLM (Qwen3.5)',
  clip_tokenizers: 'CLIP tokenizers',
  asr: 'ASR (Qwen3-ASR)',
  segmentation: 'SAM 2.1 selection model',
  matting: 'ViTMatte soft-edge model',
  geometry: 'MoGe-3 geometry model',
  lama: 'LaMa object-removal model',
  controlnet: 'Union ControlNet (Replace)',
}

/** 6911003543 → "6.91 GB" (decimal, as macOS and Hugging Face count); null/0 → "unknown size". */
export function gbLabel(bytes: number | null | undefined): string {
  if (bytes == null || bytes <= 0) return 'unknown size'
  return `${(bytes / 1e9).toFixed(2)} GB`
}

/** Bytes of a download so far; a null total is not known yet. */
export interface DownloadBytes {
  downloaded_bytes: number
  download_bytes: number | null
}

/** Download progress in whole percent, or null without a known size. */
export function downloadPercent(info: DownloadBytes): number | null {
  if (info.download_bytes === null || info.download_bytes <= 0) return null
  return Math.min(100, Math.floor((info.downloaded_bytes / info.download_bytes) * 100))
}

// -- module-singleton state ---------------------------------------------------

const open = ref(false)
/** Catalog entry whose install is being confirmed or requested. */
const requestedId = ref<string | null>(null)
/** The install the backend works on; kept here to announce how it ended. */
const running = ref<{ id: string; title: string } | null>(null)
/** The request that starts an install is on its way. */
let requesting = false
/** Catalog entry that keeps every other one from being installed. */
const installingId = computed(() => requestedId.value ?? running.value?.id ?? null)
/** Local checkpoint currently being deleted (busy state). */
const deletingId = ref<string | null>(null)
/** Entry ids with a Details expansion currently open. */
const expandedIds = reactive(new Set<string>())
/** Verified entries: id → verification response (frontend-cacheable). */
const detailCache = reactive(new Map<string, VerificationInfo>())
const detailPending = reactive(new Set<string>())
/** Verification failures: id → message, shown inside the Details expansion. */
const detailErrors = reactive(new Map<string, string>())

/** Raw catalog search input text (committed on debounce / Enter). */
const searchInput = ref('')
let searchDebounce: ReturnType<typeof setTimeout> | null = null
/** True while a committed search request is in flight. */
const searching = ref(false)
/** True while a Load-more request is in flight. */
const loadingMore = ref(false)

/** Start an install and follow it. The caller has shown the size. */
async function startInstall(entry: { id: string; title: string }): Promise<void> {
  if (running.value !== null) return
  running.value = { id: entry.id, title: entry.title }
  requesting = true
  try {
    await installCatalogEntry(entry.id).finally(() => (requesting = false))
    // The fresh state starts the download polling.
    await useCheckpoints().refreshLocal()
  } catch (err) {
    running.value = null
    useToastStore().push(err instanceof BackendError ? err.message : 'Install failed', 'error')
  }
}

/** A new model is selected unless the selected one can be used. */
function selectInstalled(id: string): void {
  const { lastGenerationParams } = useUiPrefs()
  if (useCheckpoints().isInstalled(lastGenerationParams.value.model)) return
  lastGenerationParams.value = { ...lastGenerationParams.value, model: id }
}

// Every fresh model state tells how the running install is doing. A page
// loaded during an install picks it up here.
watch(useCheckpoints().modelsInfo, (info) => {
  if (info === null) return
  const install = info.install ?? null
  if (install?.status === 'downloading') {
    running.value = { id: install.id, title: install.title }
    return
  }
  const ended = running.value
  if (ended === null) return
  // The request that starts the install may still be on its way.
  if (requesting) return
  running.value = null
  if (useCheckpoints().isInstalled(ended.id)) {
    selectInstalled(ended.id)
    useToastStore().push(`${ended.title} is ready to use`)
  } else {
    const reason = install?.id === ended.id && install.error ? `: ${install.error}` : ''
    useToastStore().push(`${ended.title} was not installed${reason}`, 'error')
  }
})

export function useModelsDialog() {
  const { refreshLocal, refresh, searchCatalog, loadMoreCatalog, catalogError } = useCheckpoints()

  function openModels(): void {
    open.value = true
  }
  function closeModels(): void {
    open.value = false
  }
  function toggleModels(): void {
    open.value = !open.value
  }

  function cancelSearchDebounce(): void {
    if (searchDebounce !== null) {
      clearTimeout(searchDebounce)
      searchDebounce = null
    }
  }

  /** Commit the current search immediately, cancelling the pending debounce. */
  async function runSearch(term: string): Promise<void> {
    cancelSearchDebounce()
    searching.value = true
    try {
      await searchCatalog(term)
    } finally {
      searching.value = false
    }
  }

  /** Debounced commit of each keystroke (~300 ms). */
  function onSearchInput(): void {
    cancelSearchDebounce()
    const term = searchInput.value
    searchDebounce = setTimeout(() => {
      searchDebounce = null
      void runSearch(term)
    }, SEARCH_DEBOUNCE_MS)
  }

  /** Enter commits the search immediately. */
  function commitSearch(): void {
    void runSearch(searchInput.value)
  }

  /** Escape clears the input and falls back to the default catalog page. */
  function clearSearch(): void {
    searchInput.value = ''
    void runSearch('')
  }

  /** Append the next page of the current catalog view. */
  async function onLoadMore(): Promise<void> {
    if (loadingMore.value) return
    loadingMore.value = true
    try {
      await loadMoreCatalog()
    } finally {
      loadingMore.value = false
    }
  }

  /** Refresh resets to the un-searched page 1; the input follows. */
  async function refreshCatalog(): Promise<void> {
    cancelSearchDebounce()
    searchInput.value = ''
    await refresh()
  }

  function toggleDetails(id: string): void {
    if (expandedIds.has(id)) expandedIds.delete(id)
    else expandedIds.add(id)
  }

  /**
   * Cached verification detail; fetches once per entry on first expand.
   * A failure is reported through `detailErrors` — the expansion shows the
   * error (and the HF link) in place, rather than a toast behind the modal.
   * Retrying the expansion re-requests the verification.
   */
  async function detailsFor(id: string): Promise<VerificationInfo | null> {
    const cached = detailCache.get(id)
    if (cached) return cached
    if (detailPending.has(id)) return null
    detailPending.add(id)
    detailErrors.delete(id)
    try {
      const verified = await verifyCatalogEntry(id)
      detailCache.set(id, verified)
      return verified
    } catch (err) {
      detailErrors.set(id, err instanceof BackendError ? err.message : 'Verification failed')
      return null
    } finally {
      detailPending.delete(id)
    }
  }

  /**
   * Verify → size-confirm → start the install, for a not-installed catalog
   * entry. Resolves when the download runs or nothing was started.
   */
  async function installCandidate(entry: CatalogEntry): Promise<void> {
    const toast = useToastStore()
    const confirm = useConfirmStore()
    if (installingId.value !== null) {
      toast.push('An install is already running', 'error')
      return
    }
    requestedId.value = entry.id
    try {
      const cached = detailCache.get(entry.id)
      const verified = cached ?? (await verifyCatalogEntry(entry.id))
      detailCache.set(entry.id, verified)
      const gb =
        verified.size_bytes != null && verified.size_bytes > 0
          ? (verified.size_bytes / 1e9).toFixed(2)
          : null
      const lines = [
        `${gb ? `${gb} GB` : 'Unknown size'} will be downloaded from ${verified.repo_id}.`,
        `Embedded LoRA keys: ${verified.embedded_lora_keys}, embedding keys: ${verified.embedded_embedding_keys}.`,
        ...(verified.flagged.length > 0
          ? [`Flagged keywords: ${verified.flagged.join(', ')}`]
          : []),
      ]
      const ok = await confirm.ask({
        title: `Install ${entry.title}?`,
        message: lines.join('\n'),
        confirmLabel: gb ? `Install (${gb} GB)` : 'Install',
      })
      if (ok) await startInstall(entry)
    } catch (err) {
      toast.push(err instanceof BackendError ? err.message : 'Install failed', 'error')
    } finally {
      requestedId.value = null
    }
  }

  /** Confirm → DELETE /models/{id} → refresh. Only hf_cache entries qualify. */
  async function deleteLocal(id: string, label: string): Promise<void> {
    const toast = useToastStore()
    const confirm = useConfirmStore()
    if (deletingId.value !== null) return
    const ok = await confirm.ask({
      title: `Delete ${label}?`,
      message: `${label} is removed from the HF cache and its disk space is freed. It can be re-installed from the catalog.`,
      confirmLabel: 'Delete',
    })
    if (!ok) return
    deletingId.value = id
    try {
      const result = await deleteModel(id)
      await refreshLocal()
      toast.push(`${label} deleted — ${gbLabel(result.freed_bytes)} freed`, 'info')
    } catch (err) {
      toast.push(err instanceof BackendError ? err.message : 'Delete failed', 'error')
    } finally {
      deletingId.value = null
    }
  }

  return {
    open,
    catalogError,
    installingId,
    deletingId,
    expandedIds,
    detailCache,
    detailErrors,
    detailPending,
    searchInput,
    searching,
    loadingMore,
    openModels,
    closeModels,
    toggleModels,
    toggleDetails,
    detailsFor,
    installCandidate,
    startInstall,
    deleteLocal,
    onSearchInput,
    commitSearch,
    clearSearch,
    onLoadMore,
    refresh: refreshCatalog,
  }
}
