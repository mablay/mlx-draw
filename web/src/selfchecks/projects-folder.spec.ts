// src/selfchecks/projects-folder.spec.ts
//
// Dev-only self-check for the projects folder
// (@doc docs/frontend/projects-folder.md), executed by the self-check runner
// (@doc web/src/selfchecks/README.md). A directory of the origin-private file
// system stands in for the user's folder — its permission is always
// granted, so the save and open paths run without a picker or prompt. It
// asserts: a named first save writes a decodable file and links it; an
// edit sets the unsaved marker (persisted); the next save overwrites the
// same file and clears it; a name taken by another project is refused; a
// linked file replaced by another project breaks the link; without a name
// the save opens the name dialog; listing keeps only top-level project
// files; the header sniff agrees with `isProjectFile`; opening sets the
// document name from the file name and links the file, as the bridge
// snapshot reports; the stored link matches the live one.
//
// It snapshots the live document, the IndexedDB `current` project, the
// stored link and the folder state, and restores them afterwards.

import { nextTick } from 'vue'
import { dispatchAction } from '@/application/actions'
import { snapshot } from '@/application/agentBridge'
import { applySpriteRename } from '@/application/rename'
import { createRasterSurface } from '@/canvas/raster'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useProjectNameDialog } from '@/composables/useProjectNameDialog'
import { startProjectsFolder, useProjectsFolder } from '@/composables/useProjectsFolder'
import {
  decode,
  encodeDocument,
  isProjectFile,
  readProjectMeta,
  sniffProjectBlob,
} from '@/project/codec'
import { clearSavedProject, loadBlob, saveBlob } from '@/project/persistence'
import {
  listProjects,
  loadFolderLink,
  readFolderFile,
  saveFolderLink,
  writeFolderFile,
} from '@/project/projectsFolder'
import type { Document, DocumentId } from '@/types/canvas'
import { buildFixtureDocument } from './fixture'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

const TEST_DIR = 'selfcheck-projects-folder'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

/** Let watchers run and the fire-and-forget link writes land. */
async function settle(): Promise<void> {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 50))
}

async function requireFile(dir: FileSystemDirectoryHandle, fileName: string): Promise<File> {
  const file = await readFolderFile(dir, fileName)
  if (!file) throw new Error(`${fileName} is missing`)
  return file
}

async function fileNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = []
  for await (const entry of dir.values()) names.push(entry.name)
  return names.sort()
}

/** A fixture document with its own id, named "Untitled". */
function testDocument(id: string): Document {
  const { doc } = buildFixtureDocument()
  return { ...doc, id: id as DocumentId, name: 'Untitled' }
}

async function plainWebp(): Promise<Blob> {
  const surface = createRasterSurface(8, 8)
  surface.ctx.fillStyle = 'rgb(200, 30, 30)'
  surface.ctx.fillRect(0, 0, 8, 8)
  return new Promise((resolve, reject) =>
    surface.canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('toBlob returned null'))),
      'image/webp',
      1,
    ),
  )
}

export async function runProjectsFolderSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const folder = useProjectsFolder()
  const names = useProjectNameDialog()

  await startProjectsFolder()
  const priorDocument = doc.document.value
  const priorBlob = await loadBlob()
  const priorLink = await loadFolderLink()
  const priorHandle = folder.handle.value
  const priorStatus = folder.status.value

  const root = await navigator.storage.getDirectory()
  await root.removeEntry(TEST_DIR, { recursive: true }).catch(() => undefined)
  const dir = await root.getDirectoryHandle(TEST_DIR, { create: true })

  try {
    await assert('project-open is unavailable without a connected folder', async () => {
      folder.handle.value = null
      folder.status.value = 'none'
      const result = await dispatchAction({ type: 'project-open', fileName: 'Sketch.webp' })
      expectEq(result.status, 'rejected', 'project-open status')
    })

    folder.handle.value = dir
    folder.status.value = 'ready'
    const first = testDocument('pf-first')
    doc.replaceDocument(first)
    await settle()

    await assert('a named first save writes a decodable file and links it', async () => {
      const result = await dispatchAction({ type: 'project-save', name: 'Sketch A' })
      expectEq(result.status, 'applied', 'save status')
      const file = await requireFile(dir, 'Sketch A.webp')
      const decoded = await decode(await file.arrayBuffer())
      expectEq(decoded.meta.id, 'pf-first', 'file document id')
      expectEq(decoded.meta.name, 'Sketch A', 'file document name')
      expectEq(doc.document.value.name, 'Sketch A', 'document renamed')
      expectEq(folder.linkedFileName.value, 'Sketch A.webp', 'linked file')
      expectEq(folder.unsaved.value, false, 'clean after save')
    })

    await assert('an edit sets the unsaved marker, and it is stored', async () => {
      const [sprite] = doc.sprites.value
      if (!sprite) throw new Error('fixture has no sprite')
      applySpriteRename(sprite.id, 'Edited')
      await settle()
      expectEq(folder.unsaved.value, true, 'unsaved after edit')
      expectEq((await loadFolderLink())?.dirty, true, 'stored dirty flag')
    })

    await assert('the next save overwrites the same file and clears the marker', async () => {
      const result = await dispatchAction({ type: 'project-save' })
      expectEq(result.status, 'applied', 'save status')
      expectEq(await fileNames(dir), ['Sketch A.webp'], 'folder entries')
      const decoded = await decode(await (await requireFile(dir, 'Sketch A.webp')).arrayBuffer())
      expectEq(decoded.meta.sprites[0]?.name, 'Edited', 'edit in the file')
      expectEq(folder.unsaved.value, false, 'clean after save')
      await settle()
      expectEq(
        await loadFolderLink(),
        {
          documentId: 'pf-first',
          fileName: 'Sketch A.webp',
          dirty: false,
        },
        'stored link',
      )
    })

    const otherBlob = await encodeDocument({ ...testDocument('pf-other'), name: 'Other' })
    await writeFolderFile(dir, 'Other.webp', otherBlob)

    await assert('a name already taken by another project is refused', async () => {
      doc.replaceDocument(testDocument('pf-second'))
      await settle()
      expectEq(folder.linkedFileName.value, null, 'new document has no file')
      const result = await dispatchAction({ type: 'project-save', name: 'Other' })
      expectEq(result.status, 'rejected', 'save status')
      const meta = await readProjectMeta(await requireFile(dir, 'Other.webp'))
      expectEq(meta.id, 'pf-other', 'other project untouched')
    })

    await assert('without a name the first save opens the name dialog', async () => {
      const pending = dispatchAction({ type: 'project-save' })
      await settle()
      expectEq(names.state.open, true, 'name dialog open')
      expectEq(names.state.name, '', 'Untitled is not prefilled')
      names.cancel()
      expectEq((await pending).status, 'no-op', 'cancelled save status')
    })

    await assert('the name dialog shows a taken name inline and stays open', async () => {
      const pending = dispatchAction({ type: 'project-save' })
      await settle()
      names.state.name = 'Other'
      await names.confirm()
      expectEq(names.state.open, true, 'dialog still open')
      expectEq(names.state.error, 'A project named “Other” already exists', 'inline error')
      names.state.name = 'Second'
      await names.confirm()
      expectEq((await pending).status, 'applied', 'save status')
      expectEq(folder.linkedFileName.value, 'Second.webp', 'linked file')
    })

    await assert('a linked file replaced by another project breaks the link', async () => {
      await writeFolderFile(dir, 'Second.webp', otherBlob)
      const result = await dispatchAction({ type: 'project-save', name: 'Second copy' })
      expectEq(result.status, 'applied', 'save status')
      expectEq(folder.linkedFileName.value, 'Second copy.webp', 'new link')
      const kept = await readProjectMeta(await requireFile(dir, 'Second.webp'))
      expectEq(kept.id, 'pf-other', 'replacing project untouched')
      const saved = await readProjectMeta(await requireFile(dir, 'Second copy.webp'))
      expectEq(saved.id, 'pf-second', 'saved under the new name')
    })

    const plain = await plainWebp()
    await writeFolderFile(dir, 'plain.webp', plain)
    await writeFolderFile(dir, 'notes.txt', new Blob(['not a project']))
    const sub = await dir.getDirectoryHandle('sub', { create: true })
    await writeFolderFile(sub, 'Nested.webp', otherBlob)

    await assert('listing keeps only top-level project files', async () => {
      const listed = (await listProjects(dir)).map((project) => project.name).sort()
      expectEq(listed, ['Other', 'Second', 'Second copy', 'Sketch A'], 'listed projects')
    })

    await assert('the header sniff agrees with isProjectFile', async () => {
      const project = await requireFile(dir, 'Sketch A.webp')
      const samples: Array<[string, Blob]> = [
        ['project', project],
        ['plain webp', plain],
        ['text', new Blob(['not a project'])],
        ['truncated project', project.slice(0, 64)],
        ['empty', new Blob([])],
      ]
      for (const [label, blob] of samples) {
        expectEq(
          await sniffProjectBlob(blob),
          isProjectFile(await blob.arrayBuffer()),
          `${label} sniff`,
        )
      }
      expectEq(await sniffProjectBlob(project), true, 'project sniff is positive')
    })

    await assert('opening takes the document name from the file name and links it', async () => {
      await writeFolderFile(dir, 'Renamed.webp', await requireFile(dir, 'Sketch A.webp'))
      const result = await dispatchAction({ type: 'project-open', fileName: 'Renamed.webp' })
      expectEq(result.status, 'applied', 'open status')
      expectEq(doc.document.value.id, 'pf-first', 'document id from the file')
      expectEq(doc.document.value.name, 'Renamed', 'name from the file name')
      expectEq(folder.linkedFileName.value, 'Renamed.webp', 'linked file')
      expectEq(folder.unsaved.value, false, 'clean after open')
      expectEq(
        snapshot().projectsFolder,
        {
          status: 'ready',
          folderName: TEST_DIR,
          linkedFileName: 'Renamed.webp',
          unsaved: false,
        },
        'snapshot projects folder',
      )
      await settle()
      expectEq(
        await loadFolderLink(),
        {
          documentId: 'pf-first',
          fileName: 'Renamed.webp',
          dirty: false,
        },
        'stored link',
      )
    })

    await assert('opening a file that is not there rejects', async () => {
      const result = await dispatchAction({ type: 'project-open', fileName: 'Missing.webp' })
      expectEq(result.status, 'rejected', 'open status')
      expectEq(doc.document.value.name, 'Renamed', 'document unchanged')
    })
  } catch (error) {
    results.push({
      name: 'projects folder self-check aborted (unexpected error)',
      pass: false,
      actual: throwMessage(error),
      expected: 'no error',
    })
  } finally {
    names.cancel()
    doc.replaceDocument(priorDocument)
    folder.handle.value = priorHandle
    folder.status.value = priorStatus
    await settle()
    await saveFolderLink(priorLink)
    if (priorBlob) await saveBlob(priorBlob)
    else await clearSavedProject()
    await root.removeEntry(TEST_DIR, { recursive: true }).catch(() => undefined)
  }

  return results
}
