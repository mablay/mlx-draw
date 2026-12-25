// project/projectsFolder.ts
//
// The projects folder (@doc docs/frontend/projects-folder.md): one folder on
// disk, picked by the user through the File System Access API, that holds
// project files. This module is the storage layer only — no reactive state:
//
//  - the folder handle and the save link persist in their own IndexedDB
//    database (`mlxdraw-folder`, store `folder`, keys `handle` and `link`)
//    through idb-keyval, the pattern of the clipboard cache;
//  - permission is queried and requested on the handle; a query never
//    prompts, a request needs a user gesture;
//  - listing reads only the folder's top level and keeps `.webp` files whose
//    chunk headers carry project metadata, so plain images are skipped and
//    no raster is decoded;
//  - writes go through `createWritable`, which writes a swap file and
//    replaces the target on close, so a failed save never leaves half a file.
//
// Every function that touches files takes the directory handle, so the
// self-checks can pass the origin-private file system root instead of a
// user-picked folder.

import { createStore, del, get, set } from 'idb-keyval'
import { sniffProjectBlob } from '@/project/codec'

const FOLDER_DB_NAME = 'mlxdraw-folder'
const FOLDER_STORE_NAME = 'folder'
const HANDLE_KEY = 'handle'
const LINK_KEY = 'link'
/** Lets the browser reopen the picker where the user last chose a folder. */
const PICKER_ID = 'mlxdraw-projects'
const PROJECT_EXTENSION = '.webp'

/** Which project file a document saves to, and whether it changed since. */
export interface FolderLink {
  documentId: string
  fileName: string
  /** The document changed after its last save to the file. */
  dirty: boolean
}

/** One listed project: its file name, display name and the file itself (the cover). */
export interface FolderProject {
  fileName: string
  /** The file name without its extension — the project's name. */
  name: string
  file: File
  lastModified: number
}

type FolderPermission = 'granted' | 'prompt' | 'denied'

// Chromium-only parts of the File System Access API that the DOM typings
// do not carry yet.
interface PermissionedHandle {
  queryPermission?: (descriptor: { mode: 'readwrite' }) => Promise<FolderPermission>
  requestPermission?: (descriptor: { mode: 'readwrite' }) => Promise<FolderPermission>
}
type DirectoryPicker = (options: {
  id: string
  mode: 'readwrite'
}) => Promise<FileSystemDirectoryHandle>

const folderStore = createStore(FOLDER_DB_NAME, FOLDER_STORE_NAME)

function directoryPicker(): DirectoryPicker | null {
  const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker })
    .showDirectoryPicker
  return typeof picker === 'function' ? picker.bind(window) : null
}

/** Whether this browser can pick a folder at all (Chromium-based browsers). */
export function folderAccessSupported(): boolean {
  return directoryPicker() !== null
}

/**
 * Ask the user for a folder with read and write access. Resolves null when
 * the picker is dismissed; other failures throw.
 */
export async function pickFolder(): Promise<FileSystemDirectoryHandle | null> {
  const picker = directoryPicker()
  if (!picker) throw new Error('this browser cannot open folders')
  try {
    return await picker({ id: PICKER_ID, mode: 'readwrite' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null
    throw error
  }
}

export async function loadFolderHandle(): Promise<FileSystemDirectoryHandle | null> {
  const value = await get<unknown>(HANDLE_KEY, folderStore)
  return value instanceof FileSystemDirectoryHandle ? value : null
}

export async function saveFolderHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  await set(HANDLE_KEY, handle, folderStore)
}

export async function loadFolderLink(): Promise<FolderLink | null> {
  const value = await get<unknown>(LINK_KEY, folderStore)
  if (typeof value !== 'object' || value === null) return null
  const link = value as Partial<FolderLink>
  if (
    typeof link.documentId !== 'string' ||
    typeof link.fileName !== 'string' ||
    typeof link.dirty !== 'boolean'
  ) {
    return null
  }
  return { documentId: link.documentId, fileName: link.fileName, dirty: link.dirty }
}

export async function saveFolderLink(link: FolderLink | null): Promise<void> {
  if (link) await set(LINK_KEY, { ...link }, folderStore)
  else await del(LINK_KEY, folderStore)
}

/** Forget the folder and the link; nothing on disk changes. */
export async function clearFolder(): Promise<void> {
  await del(HANDLE_KEY, folderStore)
  await del(LINK_KEY, folderStore)
}

/** The current read-write permission, without ever prompting. */
export async function queryFolderPermission(
  handle: FileSystemDirectoryHandle,
): Promise<FolderPermission> {
  const query = (handle as PermissionedHandle).queryPermission
  return query ? query.call(handle, { mode: 'readwrite' }) : 'granted'
}

/**
 * Ask for read-write permission. Must be called while a user gesture is
 * still active (first thing in a click or keydown handler).
 */
export async function requestFolderPermission(
  handle: FileSystemDirectoryHandle,
): Promise<FolderPermission> {
  const request = (handle as PermissionedHandle).requestPermission
  return request ? request.call(handle, { mode: 'readwrite' }) : 'granted'
}

/** The project name a file name stands for: the name without `.webp`. */
export function projectNameOf(fileName: string): string {
  return fileName.toLowerCase().endsWith(PROJECT_EXTENSION)
    ? fileName.slice(0, -PROJECT_EXTENSION.length)
    : fileName
}

/** The file name a (sanitized) project name is saved under. */
export function projectFileNameOf(name: string): string {
  return `${name}${PROJECT_EXTENSION}`
}

/** The projects at the folder's top level, most recently modified first. */
export async function listProjects(dir: FileSystemDirectoryHandle): Promise<FolderProject[]> {
  const projects: FolderProject[] = []
  for await (const entry of dir.values()) {
    if (entry.kind !== 'file') continue
    if (!entry.name.toLowerCase().endsWith(PROJECT_EXTENSION)) continue
    const file = await entry.getFile()
    if (!(await sniffProjectBlob(file))) continue
    projects.push({
      fileName: entry.name,
      name: projectNameOf(entry.name),
      file,
      lastModified: file.lastModified,
    })
  }
  return projects.sort((a, b) => b.lastModified - a.lastModified)
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError'
}

/** A top-level file of the folder, or null when there is none of that name. */
export async function readFolderFile(
  dir: FileSystemDirectoryHandle,
  fileName: string,
): Promise<File | null> {
  try {
    return await (await dir.getFileHandle(fileName)).getFile()
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** Create or replace a top-level file with `blob`. */
export async function writeFolderFile(
  dir: FileSystemDirectoryHandle,
  fileName: string,
  blob: Blob,
): Promise<void> {
  const handle = await dir.getFileHandle(fileName, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(blob)
    await writable.close()
  } catch (error) {
    // Discards the swap file; the previous file stays as it was.
    await writable.abort().catch(() => undefined)
    throw error
  }
}
