// composables/useAutosave.ts
//
// Debounced autosave: 1.5 s idle after any
// document mutation, plus a final write on visibilitychange(hidden) and
// pagehide (so the document needs no beforeunload dialog). The mutation signal is a deep watch
// on the document store's reactive document,
// so no store API churn: every mutator funnels through reactive state,
// including the brush engine's fresh-surface swaps through
// setSpriteContent/setSpriteMask, so pixel-level strokes trip it too. The
// persisted artifact is the exact "Save Project" blob (codec.encodeDocument
// → persistence.saveBlob), keeping one format across autosave, download and
// upload. Writes are serialized behind a chain and gated on a dirty flag —
// a flush racing an in-flight write never double-encodes, and a failed
// write re-arms the dirty flag (and surfaces an error toast) for the next
// trigger. Pending sprites stay excluded via codec's isPersistable filter,
// so saving during an in-flight generation is safe (decision 9).

import { onScopeDispose, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { encodeDocument } from '@/project/codec'
import { saveBlob } from '@/project/persistence'
import { useDocumentStore } from './useDocumentStore'
import { useToastStore } from './useToastStore'

const AUTOSAVE_IDLE_MS = 1500

/** Wire once in App.vue — deep-watches the document and flushes on page hide. */
export function useAutosave(): void {
  const doc = useDocumentStore()
  const toast = useToastStore()

  let timer: number | null = null
  let dirty = false
  let writes: Promise<void> = Promise.resolve()

  async function writeOnce(): Promise<void> {
    if (!dirty) return
    dirty = false
    try {
      await saveBlob(await encodeDocument(doc.document.value))
    } catch (error) {
      dirty = true
      toast.push(
        `Autosave failed: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      )
    }
  }

  function persist(): void {
    writes = writes.then(writeOnce)
  }

  function schedule(): void {
    dirty = true
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = null
      persist()
    }, AUTOSAVE_IDLE_MS)
  }

  /** Final write for visibilitychange(hidden)/pagehide; no-op when clean. */
  function flush(): void {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    persist()
  }

  watch(doc.document, schedule, { deep: true })

  useEventListener(document, 'visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
  useEventListener(window, 'pagehide', flush)

  onScopeDispose(() => {
    if (timer !== null) window.clearTimeout(timer)
  })
}
