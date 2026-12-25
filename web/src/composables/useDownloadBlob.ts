// composables/useDownloadBlob.ts
// Shared browser-download helpers. Used by CommandPalette.vue (project save,
// canvas export) and SpritesPanel.vue (per-sprite PNG export).

/**
 * Make a name safe to use in a filesystem path: everything the browser
 * download machinery can't express becomes an underscore.
 */
export function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_')
}

/**
 * Trigger a browser download of `blob` as `filename` via a throwaway object
 * URL + anchor click; the URL is revoked immediately afterwards.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/**
 * Encode a canvas as `blob` via `toBlob`. The encode runs before any
 * download/navigation is triggered, so an encoding failure aborts cleanly
 * (mirrors the encode-then-trigger pattern of the redraw pipeline).
 * Resolves null when toBlob produces nothing.
 */
export function canvasToBlob(canvas: HTMLCanvasElement, type?: string): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type))
}
