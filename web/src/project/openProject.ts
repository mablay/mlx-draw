// project/openProject.ts
//
// Project file → document, for every path that opens one. A file written by
// a newer version of the app is opened as far as this version understands
// it, together with a warning for the user
// (@doc docs/project-file-format.md#versions).

import { decode, isNewerProjectFile } from '@/project/codec'
import { fromSerialized } from '@/project/fromSerialized'
import type { Document } from '@/types/canvas'

interface OpenedProject {
  document: Document
  /** Set when a newer version of the app wrote the file. */
  warning: string | null
}

export async function openProject(buffer: ArrayBuffer): Promise<OpenedProject> {
  const newer = isNewerProjectFile(buffer)
  try {
    const document = fromSerialized(await decode(buffer))
    const warning =
      `"${document.name}" was saved by a newer version of MLX Draw. Parts of it may be missing ` +
      'here and are lost when you save it. Please update the app.'
    return { document, warning: newer ? warning : null }
  } catch (error) {
    if (!newer) throw error
    throw new Error('it was saved by a newer version of MLX Draw. Please update the app', {
      cause: error,
    })
  }
}
