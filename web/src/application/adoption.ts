// application/adoption.ts
//
// Project adoption — the one path a whole document is swapped in
// ("New project", "Upload project…", a dropped project file, a project
// opened from the projects folder). It
// centralizes the consequences every adopter must apply and the refusal
// every adopter must honor:
//
//  - the active-job guard: a running generation is never orphaned by the
//    swap (its pending sprite would vanish and its result be lost) — the
//    adoption is refused with a toast instead;
//  - the session guard: unapplied Liquify strokes and Magic Mask points are
//    not part of any document, so the adoption is refused with a toast until
//    they are applied or cancelled;
//  - the command stack is cleared: undo history refers to the replaced
//    document's sprites, so an undo across the swap would resurrect stale
//    rasters into the new document;
//  - the selection is cleared: it referenced the previous document's ids;
//  - the tool is the new document's starting tool: select when it has
//    sprites, else empty sprite.
//
// Registered as the `project-new` and `project-open` action handlers and
// separately callable (loadProjectFile) so the palette's upload flow and
// the image-drop project-file path share one implementation.

import type { Document } from '@/types/canvas'
import { ACTION_APPLIED, actionRejected, type ActionResult } from '@/types/action'
import { createEmptyDocument } from '@/canvas/document'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { sessionBlocksLeaving } from '@/composables/useToolSwitch'
import { useProjectsFolder } from '@/composables/useProjectsFolder'
import { isProjectFile } from '@/project/codec'
import { openProject } from '@/project/openProject'
import { projectNameOf, readFolderFile } from '@/project/projectsFolder'
import { recordDocumentTransition } from './journal'

/**
 * Swap the whole document in. Refused with a toast while a generation is
 * in flight or a session has unapplied work (see the header); otherwise the swap, the stack clear, the
 * selection clear and the starting tool happen together — callers own their own success
 * toasts.
 */
function adoptDocument(next: Document): ActionResult {
  // `generationBusy` includes a redraw's in-flight extract encode — the
  // swap must not race a submission whose command is not pushed yet.
  if (useJobsStore().generationBusy.value) {
    useToastStore().push('Cancel the running generation first', 'error')
    return actionRejected('a generation is in flight')
  }
  if (sessionBlocksLeaving()) return actionRejected('a session has unapplied work')
  useDocumentStore().replaceDocument(next)
  useCommandStack().clear()
  useSessionState().clearSelection()
  useSessionState().setInitialTool(next.sprites.length > 0)
  // Recorded only after the swap, the stack clear, and the selection clear
  // are all coherent — the adoption is one committed transition.
  recordDocumentTransition('document-adopted', `document ${next.id} adopted ("${next.name}")`)
  return ACTION_APPLIED
}

/** The "New project" action: a fresh empty document, adopted. */
export function newProject(): ActionResult {
  const result = adoptDocument(createEmptyDocument())
  if (result.status === 'applied') {
    useToastStore().push('Started a new project', 'info')
  }
  return result
}

/**
 * Decode a project file and adopt it, optionally under another document
 * name. Resolves the result and, when applied, the adopted document's id.
 * A decode failure leaves the current document untouched.
 */
async function adoptProjectFile(
  file: Blob,
  name?: string,
): Promise<{ result: ActionResult; documentId: Document['id'] | null }> {
  const buffer = await file.arrayBuffer()
  if (!isProjectFile(buffer)) {
    throw new Error('not a MLX Draw project file')
  }
  const { document: next, warning } = await openProject(buffer)
  if (name !== undefined) next.name = name
  const result = adoptDocument(next)
  if (warning && result.status === 'applied') useToastStore().push(warning, 'warning')
  return { result, documentId: result.status === 'applied' ? next.id : null }
}

function loadFailed(error: unknown): ActionResult {
  const message = error instanceof Error ? error.message : String(error)
  useToastStore().push(`Failed to load project: ${message}`, 'error')
  return actionRejected(message)
}

/**
 * Decode a picked/dropped project file and adopt it. A file that is not a
 * project blob is rejected with the standard load-failure toast; a
 * decode failure leaves the current document untouched. Callers that
 * must distinguish project files from images first (the drop path falls
 * through to image import) sniff with `isProjectFile` before calling.
 */
export async function loadProjectFile(file: File): Promise<ActionResult> {
  try {
    const { result } = await adoptProjectFile(file)
    if (result.status === 'applied') {
      useToastStore().push(`Loaded ${file.name}`, 'info')
    }
    return result
  } catch (error) {
    return loadFailed(error)
  }
}

/**
 * Open a project from the projects folder
 * (@doc docs/frontend/projects-folder.md#opening-a-project): the file is
 * adopted under its file name (renames made on disk carry over) and
 * becomes the document's save target, clean.
 */
export async function openFolderProject(fileName: string): Promise<ActionResult> {
  const folder = useProjectsFolder()
  const dir = folder.handle.value
  if (!dir || folder.status.value !== 'ready') {
    return actionRejected('the projects folder is not connected')
  }
  try {
    const file = await readFolderFile(dir, fileName)
    if (!file) throw new Error(`${fileName} is not in ${dir.name}`)
    const { result, documentId } = await adoptProjectFile(file, projectNameOf(fileName))
    if (documentId) {
      folder.linkDocument(documentId, fileName)
      useToastStore().push(`Opened ${fileName}`, 'info')
    }
    return result
  } catch (error) {
    return loadFailed(error)
  }
}
