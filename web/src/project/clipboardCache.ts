// project/clipboardCache.ts
//
// The internal clipboard cache (@doc docs/frontend/clipboard.md#the-clipboard-cache):
// the last copy's full-fidelity sprites, encoded with the project codec,
// next to the fingerprint of the image the copy put on the system
// clipboard. One entry under one fixed key, in its own IndexedDB database
// (`mlxdraw-clipboard`, store `clip`, key `current`) through idb-keyval —
// a database of its own because idb-keyval opens one store per database.
// IndexedDB is shared by every tab of the origin and survives reloads, so
// a copy pastes back in another tab or after a reload.

import { createStore, get, set } from 'idb-keyval'

const CLIPBOARD_DB_NAME = 'mlxdraw-clipboard'
const CLIPBOARD_STORE_NAME = 'clip'
const CLIPBOARD_KEY = 'current'
const CLIPBOARD_ENTRY_VERSION = 1

/** Exact size and raw-pixel hash of a clipboard image. */
export interface ImageFingerprint {
  width: number
  height: number
  hash: string
}

/** The cached copy: the codec-encoded sprites and the fingerprint of the image written with them. */
export interface ClipboardCacheEntry {
  version: typeof CLIPBOARD_ENTRY_VERSION
  fingerprint: ImageFingerprint
  /** A project file holding only the copied sprites, in z-order. */
  sprites: Blob
}

const clipboardStore = createStore(CLIPBOARD_DB_NAME, CLIPBOARD_STORE_NAME)

export function clipboardCacheEntry(
  fingerprint: ImageFingerprint,
  sprites: Blob,
): ClipboardCacheEntry {
  return { version: CLIPBOARD_ENTRY_VERSION, fingerprint, sprites }
}

export async function saveClipboardCache(entry: ClipboardCacheEntry): Promise<void> {
  await set(CLIPBOARD_KEY, entry, clipboardStore)
}

/** The cached copy, or null when there is none or it is not a valid entry. */
export async function loadClipboardCache(): Promise<ClipboardCacheEntry | null> {
  const value = await get<unknown>(CLIPBOARD_KEY, clipboardStore)
  if (typeof value !== 'object' || value === null) return null
  const entry = value as Partial<ClipboardCacheEntry>
  const fingerprint = entry.fingerprint
  if (entry.version !== CLIPBOARD_ENTRY_VERSION || !(entry.sprites instanceof Blob)) return null
  if (
    typeof fingerprint !== 'object' ||
    typeof fingerprint.width !== 'number' ||
    typeof fingerprint.height !== 'number' ||
    typeof fingerprint.hash !== 'string'
  ) {
    return null
  }
  return entry as ClipboardCacheEntry
}
