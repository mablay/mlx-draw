// composables/useModelsDialog.ts
//
// Models dialog state (@doc docs/frontend/models-dialog.md): module-singleton
// open flag, install / delete actions, and a per-entry verification detail
// cache. Installing happens only here — the Generation panel dropdown and
// the Setup Check pick-model row are local-only and steer to this dialog.
//
// Install flow (moved here from the old picker flow): verify the not-yet-
// installed catalog entry (one ranged header GET — size, flagged keywords,
// embedded LoRA/embedding counts), ask for a size confirmation, install
// (indeterminate busy state — the backend install is a long-running
// synchronous POST without progress or cancel), then refresh the local
// list. Install errors surface as toasts.
//
// Delete flow: the destructive confirm (useConfirmStore) guards the call;
// only HF-cache-installed catalog checkpoints are deletable, and the
// backend answers with the freed bytes, surfaced as a toast.

import { reactive, ref } from 'vue'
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

// -- module-singleton state ---------------------------------------------------

const open = ref(false)
/** Catalog entry currently installing (indeterminate busy state). */
const installingId = ref<string | null>(null)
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
   * Verify → size-confirm → install → refresh, for a not-installed catalog
   * entry. Resolves true only when the model is installed locally, so the
   * caller can act on it; false leaves everything untouched.
   */
  async function installCandidate(entry: CatalogEntry): Promise<boolean> {
    const toast = useToastStore()
    const confirm = useConfirmStore()
    if (installingId.value !== null) {
      toast.push('An install is already running', 'error')
      return false
    }
    installingId.value = entry.id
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
      if (!ok) return false
      await installCatalogEntry(entry.id)
      await refreshLocal()
      toast.push(`${entry.title} installed`, 'info')
      return true
    } catch (err) {
      toast.push(err instanceof BackendError ? err.message : 'Install failed', 'error')
      return false
    } finally {
      installingId.value = null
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
    deleteLocal,
    onSearchInput,
    commitSearch,
    clearSearch,
    onLoadMore,
    refresh: refreshCatalog,
  }
}
