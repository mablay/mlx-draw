// composables/useProjectsFolder.ts
//
// Reactive state of the projects folder (@doc docs/frontend/projects-folder.md):
// module singleton holding the folder handle, its access status, and the
// link between the live document and the file it saves to. Storage and
// file operations live in src/project/projectsFolder.ts; this module owns
// the state machine around them:
//
//  - startup reads the stored handle and only queries permission — a
//    prompt needs a user gesture, so a folder whose permission lapsed is
//    `needs-permission` until the user clicks or presses ⌘S;
//  - `ensureReady()` is the gesture-time entry: it calls
//    `requestPermission` before anything else awaits, while the click or
//    keydown activation is still valid;
//  - the unsaved marker: the first document mutation after a save to the
//    file sets the link's `dirty` flag (the same deep document watch that
//    drives autosave); a whole-document swap is not a mutation. The flag
//    persists with the link, so it survives a reload.

import { computed, ref, shallowRef, watch } from 'vue'
import {
  clearFolder,
  folderAccessSupported,
  loadFolderHandle,
  loadFolderLink,
  pickFolder,
  queryFolderPermission,
  requestFolderPermission,
  saveFolderHandle,
  saveFolderLink,
  type FolderLink,
} from '@/project/projectsFolder'
import { useDocumentStore } from './useDocumentStore'
import { useToastStore } from './useToastStore'

/**
 * `unsupported`: the browser has no folder picker. `none`: no folder
 * chosen. `needs-permission`: a folder is stored but access must be
 * granted again. `ready`: the folder can be read and written.
 */
type FolderStatus = 'unsupported' | 'none' | 'needs-permission' | 'ready'

const status = ref<FolderStatus>('none')
const handle = shallowRef<FileSystemDirectoryHandle | null>(null)
const link = ref<FolderLink | null>(null)
/** Document mutations seen so far; a save compares it to spot edits made while it ran. */
const mutationCount = ref(0)
let started: Promise<void> | null = null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function persistLink(): void {
  void saveFolderLink(link.value).catch((error: unknown) => {
    useToastStore().push(`Could not store the save link: ${errorMessage(error)}`, 'error')
  })
}

async function probe(): Promise<void> {
  if (!folderAccessSupported()) {
    status.value = 'unsupported'
    return
  }
  const stored = await loadFolderHandle()
  link.value = await loadFolderLink()
  if (!stored) {
    status.value = 'none'
    return
  }
  const permission = await queryFolderPermission(stored).catch(() => 'denied' as const)
  if (permission === 'denied') {
    await forget()
    return
  }
  handle.value = stored
  status.value = permission === 'granted' ? 'ready' : 'needs-permission'
}

/** Drop the folder and the link (nothing on disk changes). */
async function forget(): Promise<void> {
  handle.value = null
  link.value = null
  status.value = folderAccessSupported() ? 'none' : 'unsupported'
  await clearFolder()
}

function watchDocumentChanges(): void {
  const doc = useDocumentStore()
  watch(
    () => doc.document.value,
    (next, previous) => {
      // A swapped-in document (adoption, startup restore) is not an edit.
      if (next !== previous) return
      mutationCount.value += 1
      const current = link.value
      if (current && !current.dirty && current.documentId === next.id) {
        link.value = { ...current, dirty: true }
        persistLink()
      }
    },
    { deep: true },
  )
}

/** Wire once in App.vue: probe the stored folder and watch for edits. */
export function startProjectsFolder(): Promise<void> {
  if (!started) {
    watchDocumentChanges()
    started = probe().catch((error: unknown) => {
      status.value = folderAccessSupported() ? 'none' : 'unsupported'
      useToastStore().push(`Could not read the projects folder: ${errorMessage(error)}`, 'error')
    })
  }
  return started
}

export function useProjectsFolder() {
  const doc = useDocumentStore()

  const folderName = computed(() => handle.value?.name ?? null)
  /** The link, when it belongs to the live document. */
  const liveLink = computed(() =>
    link.value && link.value.documentId === doc.document.value.id ? link.value : null,
  )
  const linkedFileName = computed(() => liveLink.value?.fileName ?? null)
  /** The live document is linked to a file and changed since it was saved there. */
  const unsaved = computed(() => liveLink.value?.dirty ?? false)

  /**
   * Make the folder usable from inside a user gesture. Calls
   * `requestPermission` synchronously when access lapsed, so call it first
   * in the click or keydown handler, before any other await. Resolves the
   * handle, or null when there is no folder or access was refused.
   */
  function ensureReady(): Promise<FileSystemDirectoryHandle | null> {
    const current = handle.value
    if (!current || status.value === 'none' || status.value === 'unsupported') {
      return Promise.resolve(null)
    }
    if (status.value === 'ready') return Promise.resolve(current)
    return requestFolderPermission(current).then(
      async (permission) => {
        if (handle.value !== current) return null
        if (permission === 'granted') {
          status.value = 'ready'
          return current
        }
        if (permission === 'denied') await forget()
        return null
      },
      () => null,
    )
  }

  /** Let the user pick a folder; the previous folder and link are replaced. */
  async function chooseFolder(): Promise<boolean> {
    try {
      const picked = await pickFolder()
      if (!picked) return false
      await saveFolderHandle(picked)
      handle.value = picked
      link.value = null
      await saveFolderLink(null)
      status.value = 'ready'
      return true
    } catch (error) {
      useToastStore().push(`Could not open the folder: ${errorMessage(error)}`, 'error')
      return false
    }
  }

  /** Forget the folder (its files stay on disk). */
  async function disconnect(): Promise<void> {
    await forget()
  }

  /** The folder is gone (moved or deleted): forget it and say so. */
  async function folderMissing(): Promise<void> {
    const name = folderName.value
    await forget()
    useToastStore().push(
      `The projects folder${name ? ` “${name}”` : ''} is no longer available`,
      'error',
    )
  }

  /** The current mutation count, taken when a save encodes the document. */
  function editMark(): number {
    return mutationCount.value
  }

  /**
   * Link the live document to `fileName`. `cleanSince` is the edit mark
   * taken when the saved bytes were encoded: an edit made after it keeps
   * the unsaved marker on. Without it the link starts clean (a file just
   * opened).
   */
  function linkDocument(documentId: string, fileName: string, cleanSince?: number): void {
    const dirty = cleanSince !== undefined && cleanSince !== mutationCount.value
    link.value = { documentId, fileName, dirty }
    persistLink()
  }

  return {
    status,
    handle,
    folderName,
    linkedFileName,
    unsaved,
    ensureReady,
    chooseFolder,
    disconnect,
    folderMissing,
    editMark,
    linkDocument,
  }
}
