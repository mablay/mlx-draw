// canvas/liquify-mesh.ts
//
// The pure half of Liquify (@doc docs/liquify.md): a regular vertex grid over
// one raster, and the brush stamps that move its vertices. No DOM, no WebGL.
//
// Every vertex has an identity position (where its texture coordinate sits
// in the untouched raster) and a current position (where that texture
// point is drawn). Brushes only move current positions; the renderer
// interpolates the texture across the deformed triangles. Border vertices
// are pinned, so the warped picture always covers exactly the raster's own
// rect: nothing gapes open and nothing needs a bigger sprite.
//
// Hit tests use the vertices' current positions, so a brush acts on what
// the user sees under it, whatever earlier strokes have already moved.

import type { LiquifyStamp, LiquifyStroke, LiquifyStrokeMode } from '@/types/liquify'

/** Cells along the raster's longer side. */
const CELLS_ON_LONG_SIDE = 128

/** Radial move per bloat or pucker stamp at full force, as a share of the vertex's distance to the centre. */
const BLOAT_RATE = 0.08
/** Rotation per twirl stamp at full force, in radians. */
const TWIRL_RATE = 0.08
/** Share of the gap to the neighbours' average a smooth stamp closes at full force. */
const SMOOTH_RATE = 0.5
/** Share of the gap to identity a restore stamp closes at full force. */
const RESTORE_RATE = 0.15

/** Positions closer to identity than this count as untouched. */
const IDENTITY_EPSILON = 1e-3

export interface LiquifyGrid {
  /** Raster width and height the grid spans, in pixels. */
  width: number
  height: number
  /** Vertex counts per row and per column. */
  cols: number
  rows: number
  /** Interleaved (x, y) identity positions, in raster pixels. */
  identity: Float32Array
  /** Interleaved (x, y) current positions, in raster pixels. */
  positions: Float32Array
  /** 1 for border vertices, which never move. */
  pinned: Uint8Array
  /** Triangle indices, two triangles per cell. */
  index: Uint32Array
}

/** A pristine grid over a `width × height` raster, cells close to square. */
export function createLiquifyGrid(width: number, height: number): LiquifyGrid {
  const long = Math.max(width, height)
  const cell = long / CELLS_ON_LONG_SIDE
  const cellsX = Math.max(1, Math.round(width / cell))
  const cellsY = Math.max(1, Math.round(height / cell))
  const cols = cellsX + 1
  const rows = cellsY + 1
  const identity = new Float32Array(cols * rows * 2)
  const pinned = new Uint8Array(cols * rows)
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const i = row * cols + col
      identity[i * 2] = (width * col) / cellsX
      identity[i * 2 + 1] = (height * row) / cellsY
      pinned[i] = row === 0 || col === 0 || row === rows - 1 || col === cols - 1 ? 1 : 0
    }
  }
  const index = new Uint32Array(cellsX * cellsY * 6)
  let k = 0
  for (let row = 0; row < cellsY; row++) {
    for (let col = 0; col < cellsX; col++) {
      const a = row * cols + col
      const b = a + 1
      const c = a + cols
      const d = c + 1
      index[k++] = a
      index[k++] = c
      index[k++] = b
      index[k++] = b
      index[k++] = c
      index[k++] = d
    }
  }
  return { width, height, cols, rows, identity, positions: identity.slice(), pinned, index }
}

/** Back to the pristine grid. */
export function resetGrid(grid: LiquifyGrid): void {
  grid.positions.set(grid.identity)
}

/** Whether no vertex has moved (within a thousandth of a pixel). */
export function isIdentity(grid: LiquifyGrid): boolean {
  const { positions, identity } = grid
  for (let i = 0; i < positions.length; i++) {
    if (Math.abs(positions[i]! - identity[i]!) > IDENTITY_EPSILON) return false
  }
  return true
}

/** The brush weight at a normalized distance: 1 at the centre, 0 at the rim, smooth in between. */
function falloff(normalized: number): number {
  const t = Math.min(1, Math.max(0, normalized))
  return 1 - t * t * (3 - 2 * t)
}

/** Movable vertices inside the brush, with their weights (falloff × force). */
function hits(
  grid: LiquifyGrid,
  stamp: LiquifyStamp,
  radius: number,
  force: number,
): { index: number; weight: number }[] {
  const out: { index: number; weight: number }[] = []
  if (radius <= 0 || force <= 0) return out
  const { positions, pinned } = grid
  const r2 = radius * radius
  for (let i = 0; i < pinned.length; i++) {
    if (pinned[i]) continue
    const dx = positions[i * 2]! - stamp.x
    const dy = positions[i * 2 + 1]! - stamp.y
    const d2 = dx * dx + dy * dy
    if (d2 >= r2) continue
    const weight = falloff(Math.sqrt(d2) / radius) * force
    if (weight > 0) out.push({ index: i, weight })
  }
  return out
}

/** Applies one stamp of `mode` to the grid in place. */
export function applyStamp(
  grid: LiquifyGrid,
  mode: LiquifyStrokeMode,
  stamp: LiquifyStamp,
  radius: number,
  force: number,
): void {
  const affected = hits(grid, stamp, radius, force)
  if (affected.length === 0) return
  const p = grid.positions
  switch (mode) {
    case 'warp':
      for (const { index, weight } of affected) {
        p[index * 2] = p[index * 2]! + stamp.dx * weight
        p[index * 2 + 1] = p[index * 2 + 1]! + stamp.dy * weight
      }
      return
    case 'bloat':
    case 'pucker': {
      const sign = mode === 'bloat' ? 1 : -1
      for (const { index, weight } of affected) {
        const k = sign * BLOAT_RATE * weight
        p[index * 2] = p[index * 2]! + (p[index * 2]! - stamp.x) * k
        p[index * 2 + 1] = p[index * 2 + 1]! + (p[index * 2 + 1]! - stamp.y) * k
      }
      return
    }
    case 'twirl-cw':
    case 'twirl-ccw': {
      // y points down, so a positive angle turns clockwise on screen.
      const sign = mode === 'twirl-cw' ? 1 : -1
      for (const { index, weight } of affected) {
        const angle = sign * TWIRL_RATE * weight
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const rx = p[index * 2]! - stamp.x
        const ry = p[index * 2 + 1]! - stamp.y
        p[index * 2] = stamp.x + rx * cos - ry * sin
        p[index * 2 + 1] = stamp.y + rx * sin + ry * cos
      }
      return
    }
    case 'smooth': {
      // Neighbour averages from the positions before this stamp, so the
      // result does not depend on the order vertices are visited in.
      const targets = affected.map(({ index }) => neighbourAverage(grid, index))
      affected.forEach(({ index, weight }, n) => {
        const blend = Math.min(1, SMOOTH_RATE * weight)
        const [ax, ay] = targets[n]!
        p[index * 2] = p[index * 2]! + (ax - p[index * 2]!) * blend
        p[index * 2 + 1] = p[index * 2 + 1]! + (ay - p[index * 2 + 1]!) * blend
      })
      return
    }
    case 'restore': {
      const id = grid.identity
      for (const { index, weight } of affected) {
        const blend = Math.min(1, RESTORE_RATE * weight)
        p[index * 2] = p[index * 2]! + (id[index * 2]! - p[index * 2]!) * blend
        p[index * 2 + 1] = p[index * 2 + 1]! + (id[index * 2 + 1]! - p[index * 2 + 1]!) * blend
      }
      return
    }
  }
}

/**
 * The average of a vertex's four neighbours, in displacement terms: the
 * neighbours' mean offset from identity, added to this vertex's identity.
 * Smoothing the displacement field (not the raw positions) leaves an
 * untouched grid exactly where it is.
 */
function neighbourAverage(grid: LiquifyGrid, index: number): [number, number] {
  const { cols, rows, positions: p, identity: id } = grid
  const col = index % cols
  const row = (index - col) / cols
  let sx = 0
  let sy = 0
  let n = 0
  const add = (j: number): void => {
    sx += p[j * 2]! - id[j * 2]!
    sy += p[j * 2 + 1]! - id[j * 2 + 1]!
    n++
  }
  if (col > 0) add(index - 1)
  if (col < cols - 1) add(index + 1)
  if (row > 0) add(index - cols)
  if (row < rows - 1) add(index + cols)
  return [id[index * 2]! + sx / n, id[index * 2 + 1]! + sy / n]
}

function applyStroke(grid: LiquifyGrid, stroke: LiquifyStroke): void {
  for (const stamp of stroke.stamps) {
    applyStamp(grid, stroke.mode, stamp, stroke.radius, stroke.force)
  }
}

/** Rebuilds the grid from identity by applying `strokes` in order. */
export function replayStrokes(grid: LiquifyGrid, strokes: readonly LiquifyStroke[]): void {
  resetGrid(grid)
  for (const stroke of strokes) applyStroke(grid, stroke)
}
