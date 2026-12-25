// project/persistence.ts
//
// MLX Draw autosave persistence — stores the exact CDPJ blob produced by
// project/codec.ts under one fixed key: database `mlxdraw`, object store
// `projects`, key `current`. Built on idb-keyval instead of hand-rolled raw
// IndexedDB plumbing; the db is created and opened lazily on first use.
// Callers get
// the stored Blob (or undefined when absent) and run codec.decode
// themselves, so the startup-load path is shared with "Upload project". A
// stored value that is not a Blob throws so startup can treat it as
// corruption and fall back to the seed document (decision 8).

import { createStore, del, get, set } from 'idb-keyval'

const PROJECT_DB_NAME = 'mlxdraw'
const PROJECT_STORE_NAME = 'projects'
const PROJECT_KEY = 'current'

const projectStore = createStore(PROJECT_DB_NAME, PROJECT_STORE_NAME)

export async function openDb(): Promise<void> {
  await get(PROJECT_KEY, projectStore)
}

export async function saveBlob(blob: Blob): Promise<void> {
  if (!(blob instanceof Blob)) {
    throw new Error(`saveBlob expects a project Blob, got ${blob === null ? 'null' : typeof blob}`)
  }
  await set(PROJECT_KEY, blob, projectStore)
}

export async function loadBlob(): Promise<Blob | undefined> {
  const value = await get<Blob>(PROJECT_KEY, projectStore)
  if (value === undefined) return undefined
  if (!(value instanceof Blob)) {
    throw new Error(
      `stored project under key "${PROJECT_KEY}" is not a Blob (got ${value === null ? 'null' : typeof value})`,
    )
  }
  return value
}

export async function clearSavedProject(): Promise<void> {
  await del(PROJECT_KEY, projectStore)
}
