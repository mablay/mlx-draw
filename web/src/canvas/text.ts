// canvas/text.ts
//
// Text boxes: the default and normalized text record, line layout, and the
// one renderer that draws a text record into a content raster. The raster
// is the box: text wraps at its width, and lines past its height are cut
// off by the canvas edge, so a box never grows. Pure module: no store
// access. Callers wait for `ensureFontLoaded` (canvas/fonts.ts) before
// rendering, so a render never draws with a fallback face.
// (@doc docs/frontend/text-boxes.md#rendering)

import type { RasterSurface, SpriteText, TextAlign, TextVerticalAlign } from '@/types/canvas'
import { cssFont, DEFAULT_FONT_ID, isKnownFont } from '@/canvas/fonts'
import { createRasterSurface } from '@/canvas/raster'

/** Line advance as a multiple of the font size. */
const LINE_HEIGHT = 1.2

/** Inclusive font size range, in the sprite's raster pixels. */
export const FONT_SIZE_MIN = 4
export const FONT_SIZE_MAX = 2048

const ALIGNS: readonly TextAlign[] = ['left', 'center', 'right']
const VERTICAL_ALIGNS: readonly TextVerticalAlign[] = ['top', 'middle', 'bottom']
const COLOR = /^#[0-9a-fA-F]{6}$/

/**
 * A new text box's record for a raster of the given size: "Text" in the
 * default font, white, centred, at a size that fits the word in the box.
 */
export function defaultSpriteText(rasterWidth: number, rasterHeight: number): SpriteText {
  return {
    content: 'Text',
    fontId: DEFAULT_FONT_ID,
    fontSize: clampFontSize(Math.round(Math.min(rasterHeight / 3, rasterWidth / 4))),
    color: '#ffffff',
    bold: false,
    italic: false,
    align: 'center',
    verticalAlign: 'middle',
  }
}

/** A text record with the given fields replaced, normalized. */
export function applyTextPatch(
  base: SpriteText,
  patch: { [K in keyof SpriteText]?: SpriteText[K] | undefined },
): SpriteText {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value
  }
  return normalizeSpriteText(merged) ?? base
}

export function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) return FONT_SIZE_MIN
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, size))
}

/**
 * A text record from untrusted input (a project file, an action payload):
 * an unknown font falls back to the default, the size is clamped, a bad
 * colour or alignment falls back to the default. Null when the input is
 * not a record with string content.
 */
export function normalizeSpriteText(raw: unknown): SpriteText | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Partial<Record<keyof SpriteText, unknown>>
  if (typeof record.content !== 'string') return null
  const fontId =
    typeof record.fontId === 'string' && isKnownFont(record.fontId)
      ? record.fontId
      : DEFAULT_FONT_ID
  const color =
    typeof record.color === 'string' && COLOR.test(record.color)
      ? record.color.toLowerCase()
      : '#ffffff'
  return {
    content: record.content,
    fontId,
    fontSize: clampFontSize(typeof record.fontSize === 'number' ? record.fontSize : NaN),
    color,
    bold: record.bold === true,
    italic: record.italic === true,
    align: ALIGNS.includes(record.align as TextAlign) ? (record.align as TextAlign) : 'center',
    verticalAlign: VERTICAL_ALIGNS.includes(record.verticalAlign as TextVerticalAlign)
      ? (record.verticalAlign as TextVerticalAlign)
      : 'middle',
  }
}

export function spriteTextEquals(a: SpriteText | null, b: SpriteText | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.content === b.content &&
    a.fontId === b.fontId &&
    a.fontSize === b.fontSize &&
    a.color === b.color &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.align === b.align &&
    a.verticalAlign === b.verticalAlign
  )
}

/** The first non-empty line of a text, as a display name fallback. */
export function textLabel(text: SpriteText): string {
  const line = text.content.split('\n').find((part) => part.trim() !== '')
  return line?.trim() ?? ''
}

/**
 * Break one paragraph into lines no wider than `width`: greedy by word,
 * and a word wider than the line breaks between characters.
 */
function wrapParagraph(ctx: CanvasRenderingContext2D, paragraph: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of paragraph.split(' ')) {
    const candidate = line === '' ? word : `${line} ${word}`
    if (ctx.measureText(candidate).width <= width) {
      line = candidate
      continue
    }
    if (line !== '') lines.push(line)
    line = ''
    if (ctx.measureText(word).width <= width) {
      line = word
      continue
    }
    for (const char of word) {
      const next = line + char
      if (line !== '' && ctx.measureText(next).width > width) {
        lines.push(line)
        line = char
      } else {
        line = next
      }
    }
  }
  lines.push(line)
  return lines
}

/**
 * The lines a text renders as in a box `width` raster pixels wide: each
 * `\n` starts a new line, and every paragraph wraps at the width. `ctx`
 * must already carry the text's font.
 */
function layoutText(ctx: CanvasRenderingContext2D, content: string, width: number): string[] {
  return content.split('\n').flatMap((paragraph) => wrapParagraph(ctx, paragraph, width))
}

/**
 * Draw a text record into a raster, replacing its pixels: wrapped at the
 * raster width, aligned in both directions, cropped at the raster edges.
 */
export function renderTextInto(surface: RasterSurface, text: SpriteText): void {
  const { ctx, width, height } = surface
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.font = cssFont(text)
  ctx.fillStyle = text.color
  ctx.textAlign = text.align
  ctx.textBaseline = 'middle'
  const lines = layoutText(ctx, text.content, width)
  const lineHeight = text.fontSize * LINE_HEIGHT
  const total = lines.length * lineHeight
  const top =
    text.verticalAlign === 'top'
      ? 0
      : text.verticalAlign === 'bottom'
        ? height - total
        : (height - total) / 2
  const x = text.align === 'left' ? 0 : text.align === 'right' ? width : width / 2
  lines.forEach((line, index) => {
    const lineTop = top + index * lineHeight
    if (lineTop >= height || lineTop + lineHeight <= 0) return
    ctx.fillText(line, x, lineTop + lineHeight / 2)
  })
  ctx.restore()
  surface.markDirty()
}

/** A fresh content raster of the given size with the text rendered into it. */
export function renderTextSurface(width: number, height: number, text: SpriteText): RasterSurface {
  const surface = createRasterSurface(width, height)
  renderTextInto(surface, text)
  return surface
}

/**
 * The smallest raster a text record fits in when its lines may be at most
 * `maxWidth` raster pixels wide: as wide as its widest line (wrapping only
 * past `maxWidth`) and as tall as its lines, capped at `maxHeight`. The
 * caller must have waited for the text's font.
 */
export function fittedTextRaster(
  text: SpriteText,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const ctx = createRasterSurface(1, 1).ctx
  ctx.font = cssFont(text)
  const widest = Math.max(
    1,
    ...text.content.split('\n').map((paragraph) => ctx.measureText(paragraph).width),
  )
  // One spare pixel so the measured width never wraps its own line.
  const width = Math.min(maxWidth, Math.ceil(widest) + 1)
  const lines = layoutText(ctx, text.content, width).length
  const height = Math.min(maxHeight, Math.ceil(lines * text.fontSize * LINE_HEIGHT))
  return { width, height: Math.max(1, height) }
}
