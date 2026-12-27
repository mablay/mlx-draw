// composables/useStartupRestore.ts
//
// Startup restore: on app start,
// read the autosaved project blob from IndexedDB, decode it and swap it in
// via the shared replaceDocument path. Absent blob → the store's empty
// document simply stays (no toast, no write — autosave still only persists
// after a mutation). Corrupt stored value (non-Blob or undecodable) → error
// toast and the empty document stays; the blob is deliberately left in place so a
// later version's decoder (or a manual recovery) still has the bytes.
//
// The restore runs fire-and-forget from App.vue setup — decode is async
// (createImageBitmap), so the empty canvas shows first and the restored document
// swaps in a moment later. If the user has already adopted a different
// document by then (New / Upload inside the decode window), the current one
// wins: the swap is skipped rather than clobbering it.

import { openProject } from '@/project/openProject'
import { loadBlob } from '@/project/persistence'
import { recordDocumentTransition } from '@/application/journal'
import { useDocumentStore } from './useDocumentStore'
import { useSessionState } from './useSessionState'
import { useToastStore } from './useToastStore'

/** Wire once in App.vue — restores the saved project at startup. */
export function useStartupRestore(): void {
  void restoreSavedProject()
}

async function restoreSavedProject(): Promise<void> {
  const doc = useDocumentStore()
  const toast = useToastStore()
  // The document the app started with; identity-captured so a New or
  // Upload during the async decode window is never overwritten.
  const initial = doc.document.value
  try {
    const blob = await loadBlob()
    if (!blob) return
    const { document: restored, warning } = await openProject(await blob.arrayBuffer())
    if (doc.document.value !== initial) return
    doc.replaceDocument(restored)
    useSessionState().setInitialTool(restored.sprites.length > 0)
    if (warning) toast.push(warning, 'warning')
    // The restored swap is one committed transition, recorded after it is
    // coherent (identity check passed, document replaced).
    recordDocumentTransition('startup-restored', `document ${doc.document.value.id} restored`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    toast.push(`Failed to restore the saved project: ${message}`, 'error')
  }
}
