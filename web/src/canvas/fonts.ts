// canvas/fonts.ts
//
// The bundled font catalogue text boxes choose from, and the font loading
// every text render waits for. The fonts ship with the app (open-licence
// variable fonts with a weight axis, most with an italic face), so a text
// box renders the same on every machine and offline.
// (@doc docs/frontend/text-boxes.md#fonts)

import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/inter/wght-italic.css'
import '@fontsource-variable/lora/wght.css'
import '@fontsource-variable/lora/wght-italic.css'
import '@fontsource-variable/playfair-display/wght.css'
import '@fontsource-variable/playfair-display/wght-italic.css'
import '@fontsource-variable/oswald/wght.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import '@fontsource-variable/jetbrains-mono/wght-italic.css'
import '@fontsource-variable/caveat/wght.css'
import type { SpriteText } from '@/types/canvas'

export interface FontEntry {
  id: string
  label: string
  /** The CSS family name, with the generic fallback. */
  cssFamily: string
}

export const FONT_CATALOGUE: readonly FontEntry[] = [
  { id: 'inter', label: 'Inter (sans)', cssFamily: "'Inter Variable', sans-serif" },
  { id: 'lora', label: 'Lora (serif)', cssFamily: "'Lora Variable', serif" },
  {
    id: 'playfair-display',
    label: 'Playfair Display (display serif)',
    cssFamily: "'Playfair Display Variable', serif",
  },
  { id: 'oswald', label: 'Oswald (condensed)', cssFamily: "'Oswald Variable', sans-serif" },
  {
    id: 'jetbrains-mono',
    label: 'JetBrains Mono (mono)',
    cssFamily: "'JetBrains Mono Variable', monospace",
  },
  { id: 'caveat', label: 'Caveat (handwriting)', cssFamily: "'Caveat Variable', cursive" },
]

export const DEFAULT_FONT_ID = 'inter'

/** Whether an id names a catalogue font. */
export function isKnownFont(fontId: string): boolean {
  return FONT_CATALOGUE.some((font) => font.id === fontId)
}

function fontEntry(fontId: string): FontEntry {
  return FONT_CATALOGUE.find((font) => font.id === fontId) ?? FONT_CATALOGUE[0]!
}

/** The canvas `font` shorthand for a text record; an unknown font id falls back to the default. */
export function cssFont(text: Pick<SpriteText, 'fontId' | 'fontSize' | 'bold' | 'italic'>): string {
  const style = text.italic ? 'italic' : 'normal'
  const weight = text.bold ? 700 : 400
  return `${style} ${weight} ${text.fontSize}px ${fontEntry(text.fontId).cssFamily}`
}

/**
 * Resolve once the font face a text record renders with is loaded,
 * including the subsets its characters need. A canvas draws with a
 * fallback font while a face is still loading, so every text render waits
 * for this first. A load failure resolves too: the render then uses the
 * fallback family rather than failing.
 */
export async function ensureFontLoaded(text: SpriteText): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return
  try {
    await document.fonts.load(cssFont(text), text.content || 'A')
  } catch {
    // Fall back to the generic family.
  }
}
