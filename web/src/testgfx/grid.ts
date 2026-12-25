// src/testgfx/grid.ts
//
// Grid composition for one case run — the deliverable for eyeballing
// regressions. Four cells, all rendered by frontend canvas code:
//
//   ┌───────────────────────────┬───────────────────────────┐
//   │ A: BEFORE @ base viewport │ B: AFTER @ base viewport  │
//   ├───────────────────────────┴───────────────────────────┤
//   │ C: WIRE IMAGE (RGBA)                                  │
//   ├───────────────────────────────────────────────────────┤
//   │ D: AFTER @ target viewport (result at native dims)    │
//   └───────────────────────────────────────────────────────┘
//
// C renders over a checkerboard so alpha is visible; the base renders are
// opaque fitted flattens, D is the result sprite's content at its native
// resolution. Prompt text + cell captions are drawn with fillText.

import { createRasterSurface } from '@/canvas/raster'
import type { RasterSurface } from '@/types/canvas'

export interface GridCells {
  caseName: string
  prompt: string
  beforeBase: RasterSurface
  afterBase: RasterSurface
  /** The extract PNG's raster as sent. */
  extract: RasterSurface | null
  /** The result sprite's content at native dims; null while failed/timeout. */
  result: RasterSurface | null
}

// Cell geometry: each cell is a fixed box; sources are scaled uniformly to
// fit and centered inside their content area.
const MARGIN = 16
const GAP = 16
const CAPTION_H = 30
const CELL_W = 720
const CELL_H = 520
const CHECKER = 14
const FOOTER_MIN_H = 56
const FOOTER_LINE_H = 22

function drawCheckerboard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x, y, w, h)
  ctx.fillStyle = '#c9c9c9'
  for (let row = 0; row * CHECKER < h; row++) {
    for (let col = 0; col * CHECKER < w; col++) {
      if ((row + col) % 2 === 0) continue
      ctx.fillRect(x + col * CHECKER, y + row * CHECKER, CHECKER, CHECKER)
    }
  }
}

/** Uniform scale-to-fit + centered draw of `source` into the content box. */
function drawFitted(
  ctx: CanvasRenderingContext2D,
  source: RasterSurface,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const scale = Math.min(w / source.width, h / source.height)
  const dw = source.width * scale
  const dh = source.height * scale
  ctx.drawImage(source.canvas, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh)
}

interface Cell {
  x: number
  y: number
  w: number
  h: number
  caption: string
}

function drawCell(
  ctx: CanvasRenderingContext2D,
  cell: Cell,
  source: RasterSurface | null,
  checker: boolean,
): void {
  ctx.fillStyle = '#111111'
  ctx.font = '13px monospace'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(cell.caption, cell.x, cell.y + 20)

  const cx = cell.x
  const cy = cell.y + CAPTION_H
  ctx.strokeStyle = '#999999'
  ctx.lineWidth = 1
  ctx.strokeRect(cx + 0.5, cy + 0.5, cell.w - 1, cell.h - 1)
  if (checker) drawCheckerboard(ctx, cx, cy, cell.w, cell.h)
  else {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(cx, cy, cell.w, cell.h)
  }
  if (source) {
    drawFitted(ctx, source, cx, cy, cell.w, cell.h)
  } else {
    ctx.fillStyle = '#888888'
    ctx.font = '15px monospace'
    ctx.fillText('no result (job failed or timed out)', cx + 16, cy + 28)
  }
}

function wrapText(text: string, maxChars: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/)) {
      if (word.length > maxChars) {
        if (line) {
          lines.push(line)
          line = ''
        }
        for (const chunk of word.match(new RegExp(`.{1,${maxChars}}`, 'g')) ?? []) {
          lines.push(chunk ?? '')
        }
        continue
      }
      if (line && line.length + 1 + word.length > maxChars) {
        lines.push(line)
        line = word
      } else {
        line = line ? `${line} ${word}` : word
      }
    }
    lines.push(line)
  }
  return lines
}

/**
 * Compose the grid PNG surface for one run.
 */
export function composeGrid(cells: GridCells): RasterSurface {
  const promptLines = wrapText(cells.prompt, 110)
  const footerH = Math.max(FOOTER_MIN_H, promptLines.length * FOOTER_LINE_H + 34)

  const width = MARGIN * 3 + CELL_W * 2
  const height = MARGIN * 4 + (CAPTION_H + CELL_H) * 3 + footerH

  const grid = createRasterSurface(width, height)
  const ctx = grid.ctx
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)

  const leftX = MARGIN
  const rightX = MARGIN * 2 + CELL_W
  const rowY = [MARGIN, MARGIN * 2 + CAPTION_H + CELL_H, MARGIN * 3 + (CAPTION_H + CELL_H) * 2]

  drawCell(
    ctx,
    { x: leftX, y: rowY[0]!, w: CELL_W, h: CELL_H, caption: 'A: BEFORE @ base viewport' },
    cells.beforeBase,
    false,
  )
  drawCell(
    ctx,
    { x: rightX, y: rowY[0]!, w: CELL_W, h: CELL_H, caption: 'B: AFTER @ base viewport' },
    cells.afterBase,
    false,
  )

  drawCell(
    ctx,
    {
      x: leftX,
      y: rowY[1]!,
      w: CELL_W * 2 + GAP,
      h: CELL_H,
      caption: 'C: WIRE IMAGE — extract RGBA',
    },
    cells.extract,
    true,
  )

  drawCell(
    ctx,
    {
      x: leftX,
      y: rowY[2]!,
      w: CELL_W * 2 + GAP,
      h: CELL_H,
      caption: 'D: AFTER @ target viewport — result at native dims',
    },
    cells.result,
    false,
  )

  // Footer: case name + prompt text, wrapped.
  const footerY = rowY[2]! + CAPTION_H + CELL_H + 30
  ctx.fillStyle = '#111111'
  ctx.font = '14px monospace'
  ctx.fillText(`case: ${cells.caseName}`, MARGIN, footerY)
  ctx.font = '14px monospace'
  promptLines.forEach((line, index) => {
    ctx.fillText(
      index === 0 ? `prompt: ${line}` : line,
      MARGIN,
      footerY + 24 + index * FOOTER_LINE_H,
    )
  })

  grid.markDirty()
  return grid
}
