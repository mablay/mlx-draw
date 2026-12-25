// composables/useProjectBrowser.ts
//
// The project browser (@doc docs/frontend/projects-folder.md#the-project-browser):
// module-singleton open state (the pattern of useModelsDialog), the listed
// projects of the connected folder with their cover URLs, and the browser's
// actions. Each card's cover is the project file itself — a WebP whose
// main image is the cover — shown through an object URL; the URLs are
// revoked on refresh and on close.

import { ref, shallowRef, watch } from 'vue'
import { dispatchAction } from '@/application/actions'
import { loadProjectFile } from '@/application/adoption'
import { listProjects, type FolderProject } from '@/project/projectsFolder'
import { useConfirmStore } from './useConfirmStore'
import { useDocumentStore } from './useDocumentStore'
import { useProjectsFolder } from './useProjectsFolder'
import { useToastStore } from './useToastStore'

/** One card: the listed project and its cover URL. */
export interface ProjectCard extends FolderProject {
  coverUrl: string
}

const open = ref(false)
const cards = shallowRef<ProjectCard[]>([])
const loading = ref(false)
/** Bumped by every refresh, so a slower earlier listing never wins. */
let listing = 0
let statusWatched = false

function revokeCovers(): void {
  for (const card of cards.value) URL.revokeObjectURL(card.coverUrl)
  cards.value = []
}

/**
 * Ask for one project file through the browser's file picker. Resolves
 * null when the picker is dismissed.
 */
export function pickProjectFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.webp,image/webp'
    const done = (file: File | null): void => {
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => done(input.files?.[0] ?? null))
    // Chromium fires `cancel` on a dismissed picker (113+); without it the
    // promise would stay pending forever on a cancel.
    input.addEventListener('cancel', () => done(null))
    document.body.appendChild(input)
    input.click()
  })
}

export function useProjectBrowser() {
  const folder = useProjectsFolder()

  async function refresh(): Promise<void> {
    const dir = folder.handle.value
    const run = ++listing
    revokeCovers()
    if (!dir || folder.status.value !== 'ready') return
    loading.value = true
    try {
      const projects = await listProjects(dir)
      if (run !== listing || !open.value) return
      cards.value = projects.map((project) => ({
        ...project,
        coverUrl: URL.createObjectURL(project.file),
      }))
    } catch (error) {
      if (run !== listing) return
      if (error instanceof DOMException && error.name === 'NotFoundError') {
        await folder.folderMissing()
      } else {
        const message = error instanceof Error ? error.message : String(error)
        useToastStore().push(`Could not list the projects folder: ${message}`, 'error')
      }
    } finally {
      if (run === listing) loading.value = false
    }
  }

  function openBrowser(): void {
    if (!statusWatched) {
      statusWatched = true
      // Access granted or folder changed while the browser is open: relist.
      watch([folder.status, folder.handle], () => {
        if (open.value) void refresh()
      })
    }
    open.value = true
    void refresh()
  }

  function closeBrowser(): void {
    open.value = false
    listing += 1
    loading.value = false
    revokeCovers()
  }

  /** "Allow access": call from the click handler (the prompt needs the gesture). */
  async function allowAccess(): Promise<void> {
    await folder.ensureReady()
  }

  async function chooseFolder(): Promise<void> {
    await folder.chooseFolder()
  }

  /**
   * Whether opening another project loses work: anything but a document
   * that is saved to its file without changes since.
   */
  function hasUnsavedWork(): boolean {
    return folder.linkedFileName.value === null || folder.unsaved.value
  }

  /** Open a card, after the discard confirm when the current document has unsaved work. */
  async function openProject(card: ProjectCard): Promise<void> {
    if (card.fileName === folder.linkedFileName.value && !folder.unsaved.value) {
      closeBrowser()
      return
    }
    if (hasUnsavedWork()) {
      const name = useDocumentStore().document.value.name.trim() || 'Untitled'
      const reverting = card.fileName === folder.linkedFileName.value
      const ok = await useConfirmStore().ask(
        reverting
          ? {
              title: 'Revert to the saved file?',
              message: `Reopening “${card.name}” discards the changes made since it was last saved.`,
              confirmLabel: 'Revert',
              cancelLabel: 'Keep changes',
            }
          : {
              title: 'Discard unsaved changes?',
              message: `“${name}” has changes that are not saved to the projects folder. Opening “${card.name}” discards them.`,
              confirmLabel: 'Discard and open',
              cancelLabel: 'Keep current',
            },
      )
      if (!ok) return
    }
    const result = await dispatchAction({ type: 'project-open', fileName: card.fileName })
    if (result.status === 'applied') closeBrowser()
  }

  /** The file picker path, for browsers without folder access or a file outside the folder. */
  async function uploadFile(): Promise<void> {
    const ok = await useConfirmStore().ask({
      title: 'Replace project?',
      message: 'Uploading a project file will discard the current document. This cannot be undone.',
      confirmLabel: 'Replace',
      cancelLabel: 'Keep current',
    })
    if (!ok) return
    const file = await pickProjectFile()
    if (!file) return
    const result = await loadProjectFile(file)
    if (result.status === 'applied') closeBrowser()
  }

  return {
    open,
    cards,
    loading,
    openBrowser,
    closeBrowser,
    refresh,
    allowAccess,
    chooseFolder,
    openProject,
    uploadFile,
  }
}
