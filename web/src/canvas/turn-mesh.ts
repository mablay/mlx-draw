// canvas/turn-mesh.ts
//
// The pure half of 3D Turn (@doc docs/turn-3d.md): the sprite's mesh built
// from a geometry answer, the pose math (a turn about a pivot, an in-plane
// move, a depth offset, the dolly-zoom perspective), the camera projection
// into the sprite's local raster space, the projected footprint, and
// surface picking. No renderer, no document, no Vue — a mesh is plain typed
// arrays and a pose is plain data, so the same code serves the live session,
// the commit and the self-checks.
//
// Space: the sprite's local raster is the camera's image plane (origin top
// left, y down, in raster pixels). The camera is the sprite's own — MoGe's
// predicted pinhole intrinsics with an identity pose — so an identity pose
// renders back exactly the source pixels. Camera space is right-handed,
// X right, Y up, looking down −Z. Vertex positions are re-derived from the
// grid's own sample lattice and each sample's depth, so an identity render
// is exact regardless of the transport's half-float rounding.

import { Matrix4, Quaternion, Vector3 } from 'three'
import { CELL_CUT, CELL_KEEP, type GeometryResult } from '@/backend/geometry'

/** How cut cells (depth jumps) are treated: bridged by a stretched sheet, or left as holes. */
export type TurnCutMode = 'stretch' | 'holes'

export interface TurnMesh {
  sourceWidth: number
  sourceHeight: number
  /** Pinhole intrinsics in raster pixels. */
  fxPx: number
  fyPx: number
  cxPx: number
  cyPx: number
  /** Extended vertex grid: the answer's grid plus one ring reaching the raster's border. */
  cols: number
  rows: number
  /** xyz per vertex, camera space. */
  positions: Float32Array
  /** uv per vertex, in the source raster (y down, 0–1). */
  uvs: Float32Array
  /** Extended cell coordinate per vertex — interpolates inside one cell, so it names the cell. */
  cellCoords: Float32Array
  /** One flag per extended cell, `(rows − 1) × (cols − 1)`. */
  cellFlags: Uint8Array
  /** Triangles of cells flagged keep or cut. */
  stretchIndex: Uint32Array
  /** Triangles of cells flagged keep only. */
  holesIndex: Uint32Array
  /** The default pivot: the median surface point, camera space. */
  pivot: [number, number, number]
}

/** Plain-data pose of the object relative to its camera. */
export interface TurnPose {
  /** Rotation about the pivot, camera-fixed axes: x, y, z, w. */
  quaternion: [number, number, number, number]
  /** In-plane move and depth offset, as fractions of the pivot's depth; positive dz is toward the camera. */
  dx: number
  dy: number
  dz: number
  /** Focal-length multiplier (perspective); the object is dollied so the pivot keeps its apparent size. */
  focalScale: number
  /** Pivot in the identity frame, camera space. */
  pivot: [number, number, number]
}

export function identityPose(pivot: [number, number, number]): TurnPose {
  return { quaternion: [0, 0, 0, 1], dx: 0, dy: 0, dz: 0, focalScale: 1, pivot }
}

/** A rectangle in the sprite's local raster space, pixels. */
export interface LocalRect {
  x: number
  y: number
  width: number
  height: number
}

const RING = 1

function sampleIndex(source: number, count: number, i: number): number {
  return Math.min(Math.floor(((i + 0.5) * source) / count), source - 1)
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = Float32Array.from(values).sort()
  return sorted[Math.floor(sorted.length / 2)]!
}

export function buildTurnMesh(geometry: GeometryResult): TurnMesh {
  const { width: gw, height: gh, sourceWidth: sw, sourceHeight: sh } = geometry
  const fxPx = geometry.fx * sw
  const fyPx = geometry.fy * sh
  const cxPx = geometry.cx * sw
  const cyPx = geometry.cy * sh
  const cols = gw + 2 * RING
  const rows = gh + 2 * RING

  // Per-vertex depth (distance along the view axis) of the answer's grid.
  const depth = new Float32Array(gw * gh)
  for (let n = 0; n < gw * gh; n++) {
    const zf = -geometry.points[n * 3 + 2]!
    depth[n] = Number.isFinite(zf) && zf > 0 ? zf : 1
  }

  const positions = new Float32Array(cols * rows * 3)
  const uvs = new Float32Array(cols * rows * 2)
  const cellCoords = new Float32Array(cols * rows * 2)
  for (let j = 0; j < rows; j++) {
    const gj = Math.min(gh - 1, Math.max(0, j - RING))
    const v = j === 0 ? 0 : j === rows - 1 ? 1 : (sampleIndex(sh, gh, gj) + 0.5) / sh
    for (let i = 0; i < cols; i++) {
      const gi = Math.min(gw - 1, Math.max(0, i - RING))
      const u = i === 0 ? 0 : i === cols - 1 ? 1 : (sampleIndex(sw, gw, gi) + 0.5) / sw
      const zf = depth[gj * gw + gi]!
      const n = j * cols + i
      positions[n * 3] = ((u * sw - cxPx) * zf) / fxPx
      positions[n * 3 + 1] = (-(v * sh - cyPx) * zf) / fyPx
      positions[n * 3 + 2] = -zf
      uvs[n * 2] = u
      uvs[n * 2 + 1] = v
      cellCoords[n * 2] = i
      cellCoords[n * 2 + 1] = j
    }
  }

  // Extended cell flags: ring cells copy their nearest interior cell.
  const cellCols = cols - 1
  const cellRows = rows - 1
  const cellFlags = new Uint8Array(cellCols * cellRows)
  for (let cj = 0; cj < cellRows; cj++) {
    const sj = Math.min(gh - 2, Math.max(0, cj - RING))
    for (let ci = 0; ci < cellCols; ci++) {
      const si = Math.min(gw - 2, Math.max(0, ci - RING))
      cellFlags[cj * cellCols + ci] = geometry.cells[sj * (gw - 1) + si]!
    }
  }

  const stretchIndex = buildIndex(cellFlags, cols, cellCols, cellRows, true)
  const holesIndex = buildIndex(cellFlags, cols, cellCols, cellRows, false)
  const pivot = defaultPivot(positions, stretchIndex, holesIndex)

  return {
    sourceWidth: sw,
    sourceHeight: sh,
    fxPx,
    fyPx,
    cxPx,
    cyPx,
    cols,
    rows,
    positions,
    uvs,
    cellCoords,
    cellFlags,
    stretchIndex,
    holesIndex,
    pivot,
  }
}

function buildIndex(
  flags: Uint8Array,
  cols: number,
  cellCols: number,
  cellRows: number,
  includeCut: boolean,
): Uint32Array {
  let count = 0
  for (const flag of flags) {
    if (flag === CELL_KEEP || (includeCut && flag === CELL_CUT)) count++
  }
  const index = new Uint32Array(count * 6)
  let at = 0
  for (let cj = 0; cj < cellRows; cj++) {
    for (let ci = 0; ci < cellCols; ci++) {
      const flag = flags[cj * cellCols + ci]!
      if (!(flag === CELL_KEEP || (includeCut && flag === CELL_CUT))) continue
      const a = cj * cols + ci
      const b = a + 1
      const c = a + cols
      const d = c + 1
      index[at++] = a
      index[at++] = c
      index[at++] = b
      index[at++] = b
      index[at++] = c
      index[at++] = d
    }
  }
  return index
}

/** Median of each coordinate over the vertices of the surface cells (cut cells only when nothing else exists). */
function defaultPivot(
  positions: Float32Array,
  stretchIndex: Uint32Array,
  holesIndex: Uint32Array,
): [number, number, number] {
  const index = holesIndex.length > 0 ? holesIndex : stretchIndex
  const step = Math.max(1, Math.floor(index.length / 24000))
  const xs: number[] = []
  const ys: number[] = []
  const zs: number[] = []
  for (let k = 0; k < index.length; k += step) {
    const n = index[k]!
    xs.push(positions[n * 3]!)
    ys.push(positions[n * 3 + 1]!)
    zs.push(positions[n * 3 + 2]!)
  }
  return [median(xs), median(ys), median(zs)]
}

export function indexFor(mesh: TurnMesh, mode: TurnCutMode): Uint32Array {
  return mode === 'holes' ? mesh.holesIndex : mesh.stretchIndex
}

// ---------------------------------------------------------------------------
// Pose and camera
// ---------------------------------------------------------------------------

/**
 * The object's matrix in camera space: the turn about the pivot, then the
 * in-plane move and depth offset, then the dolly that keeps the pivot's
 * apparent size under a changed focal length.
 */
export function poseMatrix(pose: TurnPose): Matrix4 {
  const [px, py, pz] = pose.pivot
  const pivotDepth = Math.max(1e-6, -pz)
  const quaternion = new Quaternion(...pose.quaternion).normalize()
  const turn = new Matrix4()
    .makeTranslation(px, py, pz)
    .multiply(new Matrix4().makeRotationFromQuaternion(quaternion))
    .multiply(new Matrix4().makeTranslation(-px, -py, -pz))
  const move = new Matrix4().makeTranslation(
    pose.dx * pivotDepth,
    pose.dy * pivotDepth,
    pose.dz * pivotDepth,
  )
  const currentDepth = pivotDepth * (1 - pose.dz)
  const dolly = new Matrix4().makeTranslation(0, 0, -(pose.focalScale - 1) * currentDepth)
  return dolly.multiply(move).multiply(turn)
}

/**
 * Projection of camera space onto `view`, a rect of the local raster:
 * pixel (u, v) of the raster maps to the matching point of clip space, so
 * the view may extend past the source raster (an off-axis frustum).
 */
export function projectionMatrix(
  mesh: TurnMesh,
  pose: TurnPose,
  view: LocalRect,
  near: number,
  far: number,
): Matrix4 {
  const fx = mesh.fxPx * pose.focalScale
  const fy = mesh.fyPx * pose.focalScale
  const b = (2 * (mesh.cxPx - view.x)) / view.width - 1
  const d = 1 - (2 * (mesh.cyPx - view.y)) / view.height
  const range = far - near
  return new Matrix4().set(
    (2 * fx) / view.width,
    0,
    -b,
    0,
    0,
    (2 * fy) / view.height,
    -d,
    0,
    0,
    0,
    -(far + near) / range,
    (-2 * far * near) / range,
    0,
    0,
    -1,
    0,
  )
}

/** Clip planes for a pose: relative to the pivot's depth so every scene scale behaves alike. */
export function clipPlanes(pose: TurnPose): { near: number; far: number } {
  const depth = Math.max(1e-6, -pose.pivot[2])
  return { near: depth * 0.02, far: depth * 200 }
}

/** The local raster pixel a camera-space point projects to, or null behind the near plane. */
export function projectPoint(
  mesh: TurnMesh,
  pose: TurnPose,
  point: Vector3,
  near: number,
): { x: number; y: number } | null {
  const w = -point.z
  if (w < near) return null
  return {
    x: (mesh.fxPx * pose.focalScale * point.x) / w + mesh.cxPx,
    y: (-mesh.fyPx * pose.focalScale * point.y) / w + mesh.cyPx,
  }
}

/**
 * The local raster rect the drawn cells cover under `pose`: the exact
 * footprint to render into. Clamped to a generous multiple of the source
 * raster so a grazing view cannot ask for an unbounded canvas. Null when
 * nothing is in front of the camera.
 */
export function projectedFootprint(
  mesh: TurnMesh,
  pose: TurnPose,
  mode: TurnCutMode,
): LocalRect | null {
  const m = poseMatrix(pose).elements
  const { near } = clipPlanes(pose)
  const index = indexFor(mesh, mode)
  const fx = mesh.fxPx * pose.focalScale
  const fy = mesh.fyPx * pose.focalScale
  const seen = new Uint8Array(mesh.cols * mesh.rows)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let k = 0; k < index.length; k++) {
    const n = index[k]!
    if (seen[n]) continue
    seen[n] = 1
    const x = mesh.positions[n * 3]!
    const y = mesh.positions[n * 3 + 1]!
    const z = mesh.positions[n * 3 + 2]!
    const w = -(m[2]! * x + m[6]! * y + m[10]! * z + m[14]!)
    if (w < near) continue
    const cx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!
    const cy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!
    const u = (fx * cx) / w + mesh.cxPx
    const v = (-fy * cy) / w + mesh.cyPx
    if (u < minX) minX = u
    if (u > maxX) maxX = u
    if (v < minY) minY = v
    if (v > maxY) maxY = v
  }
  if (!(maxX >= minX) || !(maxY >= minY)) return null
  const { sourceWidth: sw, sourceHeight: sh } = mesh
  const x0 = Math.max(-1.5 * sw, Math.floor(minX))
  const y0 = Math.max(-1.5 * sh, Math.floor(minY))
  const x1 = Math.min(2.5 * sw, Math.ceil(maxX))
  const y1 = Math.min(2.5 * sh, Math.ceil(maxY))
  if (!(x1 > x0) || !(y1 > y0)) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

/**
 * The nearest surface point under a local raster pixel: the ray from the
 * camera is intersected with the drawn triangles and the hit is returned in
 * the object's identity frame (the frame a pivot lives in). Null when the
 * pixel shows no surface.
 */
export function pickSurface(
  mesh: TurnMesh,
  pose: TurnPose,
  mode: TurnCutMode,
  pixel: { x: number; y: number },
): [number, number, number] | null {
  const inverse = poseMatrix(pose).invert()
  const direction = new Vector3(
    (pixel.x - mesh.cxPx) / (mesh.fxPx * pose.focalScale),
    -(pixel.y - mesh.cyPx) / (mesh.fyPx * pose.focalScale),
    -1,
  )
  const origin = new Vector3(0, 0, 0).applyMatrix4(inverse)
  const through = direction.clone().applyMatrix4(inverse)
  const d = through.sub(origin)
  const index = indexFor(mesh, mode)
  const p = mesh.positions
  let best = Infinity
  for (let k = 0; k < index.length; k += 3) {
    const a = index[k]! * 3
    const b = index[k + 1]! * 3
    const c = index[k + 2]! * 3
    const e1x = p[b]! - p[a]!
    const e1y = p[b + 1]! - p[a + 1]!
    const e1z = p[b + 2]! - p[a + 2]!
    const e2x = p[c]! - p[a]!
    const e2y = p[c + 1]! - p[a + 1]!
    const e2z = p[c + 2]! - p[a + 2]!
    const hx = d.y * e2z - d.z * e2y
    const hy = d.z * e2x - d.x * e2z
    const hz = d.x * e2y - d.y * e2x
    const det = e1x * hx + e1y * hy + e1z * hz
    if (Math.abs(det) < 1e-12) continue
    const inv = 1 / det
    const sx = origin.x - p[a]!
    const sy = origin.y - p[a + 1]!
    const sz = origin.z - p[a + 2]!
    const u = (sx * hx + sy * hy + sz * hz) * inv
    if (u < 0 || u > 1) continue
    const qx = sy * e1z - sz * e1y
    const qy = sz * e1x - sx * e1z
    const qz = sx * e1y - sy * e1x
    const v = (d.x * qx + d.y * qy + d.z * qz) * inv
    if (v < 0 || u + v > 1) continue
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv
    if (t > 1e-9 && t < best) best = t
  }
  if (!Number.isFinite(best)) return null
  return [origin.x + d.x * best, origin.y + d.y * best, origin.z + d.z * best]
}

/** Where a camera-space point of the identity frame lies in the source raster, with no turn applied. */
export function sourcePixelOf(
  mesh: TurnMesh,
  point: readonly [number, number, number],
): { x: number; y: number } {
  const w = Math.max(1e-9, -point[2])
  return {
    x: (mesh.fxPx * point[0]) / w + mesh.cxPx,
    y: (-mesh.fyPx * point[1]) / w + mesh.cyPx,
  }
}

/** The surface point of the identity frame behind a source raster pixel (nearest grid vertex). */
export function surfacePointAt(
  mesh: TurnMesh,
  pixel: { x: number; y: number },
): [number, number, number] {
  let bestN = 0
  let best = Infinity
  const { sourceWidth: sw, sourceHeight: sh } = mesh
  // The lattice is near-regular; search the neighbourhood of the proportional guess.
  const gi = Math.round((pixel.x / sw) * (mesh.cols - 1))
  const gj = Math.round((pixel.y / sh) * (mesh.rows - 1))
  for (let j = Math.max(0, gj - 2); j <= Math.min(mesh.rows - 1, gj + 2); j++) {
    for (let i = Math.max(0, gi - 2); i <= Math.min(mesh.cols - 1, gi + 2); i++) {
      const n = j * mesh.cols + i
      const du = mesh.uvs[n * 2]! * sw - pixel.x
      const dv = mesh.uvs[n * 2 + 1]! * sh - pixel.y
      const distance = du * du + dv * dv
      if (distance < best) {
        best = distance
        bestN = n
      }
    }
  }
  return [
    mesh.positions[bestN * 3]!,
    mesh.positions[bestN * 3 + 1]!,
    mesh.positions[bestN * 3 + 2]!,
  ]
}

// ---------------------------------------------------------------------------
// Euler readout
// ---------------------------------------------------------------------------

const DEG = 180 / Math.PI

/** Yaw (about Y), pitch (about X), roll (about Z), degrees; the rotation is Ry · Rx · Rz. */
export function quaternionToYawPitchRoll(q: readonly [number, number, number, number]): {
  yaw: number
  pitch: number
  roll: number
} {
  const m = new Matrix4().makeRotationFromQuaternion(new Quaternion(...q).normalize()).elements
  // For R = Ry·Rx·Rz the element at row 1, column 2 is −sin(pitch).
  const pitch = Math.asin(Math.max(-1, Math.min(1, -m[9]!)))
  let yaw: number
  let roll: number
  if (Math.abs(m[9]!) < 0.9999999) {
    yaw = Math.atan2(m[8]!, m[10]!)
    roll = Math.atan2(m[1]!, m[5]!)
  } else {
    yaw = Math.atan2(-m[2]!, m[0]!)
    roll = 0
  }
  return { yaw: yaw * DEG, pitch: pitch * DEG, roll: roll * DEG }
}

export function yawPitchRollToQuaternion(
  yaw: number,
  pitch: number,
  roll: number,
): [number, number, number, number] {
  const ry = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw / DEG)
  const rx = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitch / DEG)
  const rz = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), roll / DEG)
  const q = ry.multiply(rx).multiply(rz)
  return [q.x, q.y, q.z, q.w]
}
