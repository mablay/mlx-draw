// composables/useProjectActions.ts
//
// Document-level actions shared by the Command Palette and the hotkey
// registry: the explicit "Save project" (⌘S). The document is encoded to
// the project blob — the same fitted-cover image the PNG download renders,
// and the exact artifact autosave writes, so "Save project" and autosave
// stay one format — and stored in IndexedDB. Where it goes besides
// (@doc docs/frontend/projects-folder.md#saving):
//
//  - with a usable projects folder, into the document's file there; a
//    document without a file asks for a name first (or takes the one an
//    automation caller passed);
//  - otherwise it is downloaded as <name>.webp.
//
// While it encodes and writes, the toast stack shows its progress
// (@doc docs/frontend/projects-folder.md#save-progress); a save requested
// while one runs joins the running one.

import { nextTick } from 'vue'
import { encodeDocument, readProjectMeta } from '@/project/codec'
import { saveBlob } from '@/project/persistence'
import { projectFileNameOf, readFolderFile, writeFolderFile } from '@/project/projectsFolder'
import { applyDocumentRename } from '@/application/rename'
import { downloadBlob, sanitizeFilename } from '@/composables/useDownloadBlob'
import { useDocumentStore } from './useDocumentStore'
import { useProjectNameDialog } from './useProjectNameDialog'
import { useProjectsFolder } from './useProjectsFolder'
import { useSaveProgress } from './useSaveProgress'
import { useToastStore } from './useToastStore'
import { useUiPrefs } from './useUiPrefs'

/** How a save ended: written, cancelled in the name dialog, or failed (toast shown). */
export type SaveOutcome = 'saved' | 'cancelled' | 'failed'

export interface SaveOptions {
  /**
   * The project name for a document that has no file in the folder yet —
   * used instead of asking (automation cannot answer the dialog).
   */
  name?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Encode the document and store the blob through `store`, reporting both
 * to the save progress indicator.
 */
async function encodeAndStore(store: (blob: Blob) => Promise<void>): Promise<Blob> {
  const progress = useSaveProgress()
  await progress.begin()
  try {
    const blob = await encodeDocument(useDocumentStore().document.value, progress.report)
    progress.writing()
    await store(blob)
    return blob
  } finally {
    progress.end()
  }
}

let running: Promise<SaveOutcome> | null = null

function isUntitled(name: string): boolean {
  const trimmed = name.trim()
  return trimmed === '' || trimmed === 'Untitled'
}

/**
 * Whether `fileName` in the folder is free for document `documentId`: no
 * such file, or a project file of that same document. Anything else (another
 * project, a plain image) must not be overwritten.
 */
async function fileIsFreeFor(
  dir: FileSystemDirectoryHandle,
  fileName: string,
  documentId: string,
): Promise<boolean> {
  const existing = await readFolderFile(dir, fileName)
  if (!existing) return true
  const meta = await readProjectMeta(existing).catch(() => null)
  return meta?.id === documentId
}

/**
 * Save the document. Resolves `saved` when the blob is in IndexedDB and in
 * its folder file (or, without a folder, the browser download was
 * initiated — not when the OS-level download finished), `cancelled` when
 * the name dialog was dismissed, and `failed` on any error (the toast is
 * pushed here, shared by every caller).
 *
 * Call it directly from the click or keydown handler: a folder whose
 * access lapsed asks for permission first, which needs the user gesture.
 */
export function saveProject(options: SaveOptions = {}): Promise<SaveOutcome> {
  if (running) return running
  running = runSave(options).finally(() => {
    running = null
  })
  return running
}

async function runSave(options: SaveOptions): Promise<SaveOutcome> {
  const folder = useProjectsFolder()
  // First, before any other await: the permission prompt needs the gesture.
  const dir = await folder.ensureReady()
  if (!dir) return downloadProject()
  try {
    return await saveToFolder(dir, options)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      await folder.folderMissing()
      return downloadProject()
    }
    useToastStore().push(`Save failed: ${errorMessage(error)}`, 'error')
    return 'failed'
  }
}

async function saveToFolder(
  dir: FileSystemDirectoryHandle,
  options: SaveOptions,
): Promise<SaveOutcome> {
  const doc = useDocumentStore()
  const folder = useProjectsFolder()
  const toast = useToastStore()
  const documentId = doc.document.value.id

  let fileName = folder.linkedFileName.value
  // The linked file was replaced by another project (or something else)
  // under the same name: never overwrite it, save as a new project instead.
  if (fileName && !(await fileIsFreeFor(dir, fileName, documentId))) fileName = null

  if (!fileName) {
    const name = await chooseProjectName(dir, documentId, options.name)
    if (name === null) return 'cancelled'
    applyDocumentRename(name)
    fileName = projectFileNameOf(sanitizeFilename(name))
  }

  // Edits flushed so far are in the encoded bytes; one made while the save
  // runs keeps the unsaved marker on.
  await nextTick()
  const mark = folder.editMark()
  const target = fileName
  await encodeAndStore(async (blob) => {
    await writeFolderFile(dir, target, blob)
    await saveBlob(blob)
  })
  folder.linkDocument(documentId, fileName, mark)
  toast.push(`Saved ${fileName} to ${dir.name}`, 'info')
  return 'saved'
}

/** The name for a first save into the folder: the caller's, or the dialog's. */
async function chooseProjectName(
  dir: FileSystemDirectoryHandle,
  documentId: string,
  given: string | undefined,
): Promise<string | null> {
  const taken = async (name: string): Promise<string | null> =>
    (await fileIsFreeFor(dir, projectFileNameOf(sanitizeFilename(name)), documentId))
      ? null
      : `A project named “${name}” already exists`

  if (given !== undefined) {
    const name = given.trim()
    const error = name === '' ? 'the project name is empty' : await taken(name)
    if (error) throw new Error(error)
    return name
  }
  const current = useDocumentStore().document.value.name
  return useProjectNameDialog().ask({
    initial: isUntitled(current) ? '' : current.trim(),
    validate: taken,
  })
}

/** Without a usable folder: IndexedDB plus a browser download. */
async function downloadProject(): Promise<SaveOutcome> {
  const doc = useDocumentStore()
  const toast = useToastStore()
  const prefs = useUiPrefs()
  const name = doc.document.value.name.trim() || 'Untitled'
  const filename = `${sanitizeFilename(name)}.webp`
  try {
    const blob = await encodeAndStore(saveBlob)
    downloadBlob(blob, filename)
    const hint = useProjectsFolder().status.value === 'none' && !prefs.projectsFolderHintSeen.value
    if (hint) prefs.projectsFolderHintSeen.value = true
    toast.push(
      hint
        ? `Saved ${filename}. To save in place instead, connect a projects folder in the menu.`
        : `Saved ${filename}`,
      'info',
    )
    return 'saved'
  } catch (error) {
    toast.push(`Save failed: ${errorMessage(error)}`, 'error')
    return 'failed'
  }
}
