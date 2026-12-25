// src/selfchecks/brush-coords.spec.ts
//
// Self-check fixtures for the pure brush coordinate/stamp modules.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Every fixture reports actual ≈ expected within 1e-6 (`closeEnough`).

import Konva from 'konva'
import type { Vector2 } from '@/types/canvas'
import {
  screenToWorld,
  worldToLocal,
  localToWorld,
  localCircleToWorldEllipse,
  type WorldEllipse,
} from '@/tools/brush-coords'
import { placeStamps, makeBrushStamp, getBrushStamp } from '@/tools/brush-stamp'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const EPSILON = 1e-6

function closeEnough(actual: Vector2, expected: Vector2): boolean {
  return Math.abs(actual.x - expected.x) <= EPSILON && Math.abs(actual.y - expected.y) <= EPSILON
}

function fmt(point: Vector2): string {
  return `(${point.x}, ${point.y})`
}

// ---------------------------------------------------------------------------
// Step 1 — coordinate-transform fixtures
// ---------------------------------------------------------------------------

function coordsFixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, actual: Vector2, expected: Vector2): void {
    results.push({
      name,
      pass: closeEnough(actual, expected),
      actual: fmt(actual),
      expected: fmt(expected),
    })
  }

  // Identity transform — a node with default attrs maps local <-> world as-is.
  {
    const node = new Konva.Group()
    check('identity localToWorld', localToWorld(node, { x: 12, y: -4 }), { x: 12, y: -4 })
    check('identity worldToLocal', worldToLocal(node, { x: 12, y: -4 }), { x: 12, y: -4 })
    node.destroy()
  }

  // Non-uniform scale — Konva applies scale per axis (T·R·Sk·S order).
  {
    const node = new Konva.Group({ scaleX: 2, scaleY: 0.5 })
    check('non-uniform scale localToWorld', localToWorld(node, { x: 1, y: 1 }), { x: 2, y: 0.5 })
    check('non-uniform scale roundtrip', worldToLocal(node, localToWorld(node, { x: 3, y: -7 })), {
      x: 3,
      y: -7,
    })
    node.destroy()
  }

  // Rotation 45° / 90° / 180° — degrees (Konva convention); y-down screen
  // space means the point (1, 0) maps to (cos θ, sin θ).
  for (const deg of [45, 90, 180]) {
    const node = new Konva.Group({ rotation: deg })
    const rad = (deg * Math.PI) / 180
    check(`rotation ${deg}° localToWorld`, localToWorld(node, { x: 1, y: 0 }), {
      x: Math.cos(rad),
      y: Math.sin(rad),
    })
    check(`rotation ${deg}° roundtrip`, worldToLocal(node, localToWorld(node, { x: 5, y: -2 })), {
      x: 5,
      y: -2,
    })
    node.destroy()
  }

  // Rotation + scale combined — scale happens before rotation, so local
  // (1, 0) becomes 2·(cos 30°, sin 30°).
  {
    const node = new Konva.Group({ scaleX: 2, scaleY: 3, rotation: 30 })
    const rad = (30 * Math.PI) / 180
    check('rotation+scale localToWorld', localToWorld(node, { x: 1, y: 0 }), {
      x: 2 * Math.cos(rad),
      y: 2 * Math.sin(rad),
    })
    check('rotation+scale roundtrip', worldToLocal(node, localToWorld(node, { x: -4, y: 9 })), {
      x: -4,
      y: 9,
    })
    node.destroy()
  }

  // Pan + zoom on the stage — the screen->world path against a real Stage
  // (a detached container: never attached to the DOM, but required by
  // stage.add), plus the node-local chain through a nested transformed
  // group. Note the current mapping semantics: Konva's
  // getAbsoluteTransform(top) excludes the top node's own transform, so
  // worldToLocal/localToWorld operate relative to the stage WITHOUT its
  // pan/zoom (screenToWorld owns the stage inversion).
  const stage = new Konva.Stage({
    container: document.createElement('div'),
    width: 800,
    height: 600,
    x: 100,
    y: 40,
    scaleX: 2,
    scaleY: 2,
  })
  try {
    check('stage pan+zoom screenToWorld', screenToWorld(stage, { x: 300, y: 140 }), {
      x: 100,
      y: 50,
    })
    check(
      'stage pan+zoom roundtrip',
      localToWorld(stage, screenToWorld(stage, { x: 650, y: -20 })),
      // The stage as its own top node maps identity — the roundtrip lands
      // at the screenToWorld result, not the original screen point.
      { x: 275, y: -30 },
    )
    const layer = new Konva.Layer()
    const group = new Konva.Group({ x: 10, y: 20, rotation: 90, scaleX: 3, scaleY: 3 })
    layer.add(group)
    stage.add(layer)
    // Node-local mapping relative to the stage excludes the stage's
    // pan/zoom: worldToLocal inverts only layer·group.
    check('stage+group worldToLocal', worldToLocal(group, { x: 120, y: 86 }), {
      x: 22,
      y: -110 / 3,
    })
    check('stage+group localToWorld', localToWorld(group, { x: 1, y: 0 }), { x: 10, y: 23 })
  } finally {
    stage.destroy()
  }

  return results
}

function ellipseFixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function checkEllipse(
    name: string,
    actual: WorldEllipse,
    expected: { x: number; y: number; radiusX: number; radiusY: number; rotationDegrees: number },
  ): void {
    const pass =
      Math.abs(actual.x - expected.x) <= EPSILON &&
      Math.abs(actual.y - expected.y) <= EPSILON &&
      Math.abs(actual.radiusX - expected.radiusX) <= EPSILON &&
      Math.abs(actual.radiusY - expected.radiusY) <= EPSILON &&
      Math.abs(actual.rotationDegrees - expected.rotationDegrees) <= EPSILON
    results.push({
      name,
      pass,
      actual: `center (${actual.x}, ${actual.y}), radii (${actual.radiusX}, ${actual.radiusY}), rot ${actual.rotationDegrees}°`,
      expected: `center (${expected.x}, ${expected.y}), radii (${expected.radiusX}, ${expected.radiusY}), rot ${expected.rotationDegrees}°`,
    })
  }

  // Identity — a circle stays a circle at the same center.
  {
    const node = new Konva.Group()
    checkEllipse('identity circle', localCircleToWorldEllipse(node, { x: 5, y: -3 }, 10), {
      x: 5,
      y: -3,
      radiusX: 10,
      radiusY: 10,
      rotationDegrees: 0,
    })
    node.destroy()
  }

  // Pure rotation — x-axis image rotates with the node, radii unchanged.
  {
    const node = new Konva.Group({ rotation: 90 })
    checkEllipse('rotated circle', localCircleToWorldEllipse(node, { x: 0, y: 0 }, 10), {
      x: 0,
      y: 0,
      radiusX: 10,
      radiusY: 10,
      rotationDegrees: 90,
    })
    node.destroy()
  }

  // Rotation + non-uniform scale — the exact footprint of a stamp under
  // T·R·S: radii scale per axis, rotation follows the x-axis image.
  // Local (1, 1) through scale (2, 0.5) then rotate 30°, node at (10, 20):
  //   x' = 2·cos30 − 0.5·sin30, y' = 2·sin30 + 0.5·cos30.
  {
    const node = new Konva.Group({ x: 10, y: 20, scaleX: 2, scaleY: 0.5, rotation: 30 })
    const rad = (30 * Math.PI) / 180
    checkEllipse('rotated+scaled circle', localCircleToWorldEllipse(node, { x: 1, y: 1 }, 10), {
      x: 10 + 2 * Math.cos(rad) - 0.5 * Math.sin(rad),
      y: 20 + 2 * Math.sin(rad) + 0.5 * Math.cos(rad),
      radiusX: 20,
      radiusY: 5,
      rotationDegrees: 30,
    })
    node.destroy()
  }

  return results
}

export function runBrushCoordsSelfCheck(): CheckResult[] {
  const results = [...coordsFixtures(), ...ellipseFixtures()]
  logResults('brush-coords', results)
  return results
}

// ---------------------------------------------------------------------------
// Step 2 — stamp-placement fixtures
// ---------------------------------------------------------------------------

function segmentPairs(points: Vector2[]): { a: Vector2; b: Vector2 }[] {
  const pairs: { a: Vector2; b: Vector2 }[] = []
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    if (a && b) pairs.push({ a, b })
  }
  return pairs
}

function pointToSegmentDistance(point: Vector2, a: Vector2, b: Vector2): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const lengthSq = abx * abx + aby * aby
  if (lengthSq === 0) return Math.hypot(point.x - a.x, point.y - a.y)
  const t = Math.min(1, Math.max(0, ((point.x - a.x) * abx + (point.y - a.y) * aby) / lengthSq))
  return Math.hypot(point.x - (a.x + t * abx), point.y - (a.y + t * aby))
}

function stampFixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  // 100-point path with a known (recomputed) total length. Dense and smooth,
  // like a real pointermove stream: `placeStamps` walks each segment between
  // consecutive input points, carrying the path travelled since the last
  // stamp, so stamps follow the path itself.
  const points: Vector2[] = []
  for (let i = 0; i < 100; i++) {
    points.push({ x: i * 4, y: 15 * Math.sin(i / 8) })
  }
  const segments = segmentPairs(points)
  const total = segments.reduce((sum, { a, b }) => sum + Math.hypot(b.x - a.x, b.y - a.y), 0)
  const spacing = 7

  const stamps: Vector2[] = []
  let carried = 0
  for (const segment of segments) {
    // Chained: each call carries the travel since the previous stamp.
    const placement = placeStamps(segment.a, segment.b, spacing, carried)
    stamps.push(...placement.stamps)
    carried = placement.carried
  }

  const expectedCount = Math.ceil(total / spacing)
  check(
    'stamp count is ceil(total / spacing) ± 1',
    Math.abs(stamps.length - expectedCount) <= 1,
    String(stamps.length),
    `${expectedCount} ± 1`,
  )

  let maxGap = 0
  let minGap = Number.POSITIVE_INFINITY
  for (let i = 1; i < stamps.length; i++) {
    const prev = stamps[i - 1]
    const next = stamps[i]
    if (!prev || !next) continue
    const gap = Math.hypot(next.x - prev.x, next.y - prev.y)
    maxGap = Math.max(maxGap, gap)
    minGap = Math.min(minGap, gap)
  }
  check(
    'no gaps between consecutive stamps',
    maxGap <= spacing + EPSILON,
    String(maxGap),
    `≤ ${spacing}`,
  )
  check('no zero-distance duplicate stamps', minGap > 0, String(minGap), '> 0')

  // Every stamp is placed on one of the path's own segments.
  let maxOffPath = 0
  for (const stamp of stamps) {
    let nearest = Number.POSITIVE_INFINITY
    for (const { a, b } of segments) {
      nearest = Math.min(nearest, pointToSegmentDistance(stamp, a, b))
    }
    maxOffPath = Math.max(maxOffPath, nearest)
  }
  check('every stamp lies on the path', maxOffPath <= EPSILON, String(maxOffPath), `≤ ${EPSILON}`)

  // Collinear path: chaining is exact — count is floor(total / spacing) and
  // every stamp sits on the line within epsilon.
  const linePoints: Vector2[] = []
  for (let i = 0; i < 100; i++) {
    linePoints.push({ x: i * 3, y: 0 })
  }
  const lineSegments = segmentPairs(linePoints)
  const lineTotal = lineSegments.reduce(
    (sum, { a, b }) => sum + Math.hypot(b.x - a.x, b.y - a.y),
    0,
  )
  const lineStamps: Vector2[] = []
  let lineCarried = 0
  for (const segment of lineSegments) {
    const placement = placeStamps(segment.a, segment.b, spacing, lineCarried)
    lineStamps.push(...placement.stamps)
    lineCarried = placement.carried
  }
  check(
    'collinear: stamp count is floor(total / spacing)',
    lineStamps.length === Math.floor(lineTotal / spacing),
    String(lineStamps.length),
    String(Math.floor(lineTotal / spacing)),
  )
  let maxOffLine = 0
  for (const stamp of lineStamps) {
    maxOffLine = Math.max(maxOffLine, Math.abs(stamp.y))
  }
  check(
    'collinear: every stamp lies on the line',
    maxOffLine <= EPSILON,
    String(maxOffLine),
    `≤ ${EPSILON}`,
  )

  check(
    'remainder carried (< spacing)',
    carried >= 0 && carried < spacing,
    String(carried),
    `0 ≤ carried < ${spacing}`,
  )
  check(
    'travel is fully accounted: stamps · spacing + carried = path length',
    Math.abs(stamps.length * spacing + carried - total) <= 1e-6 * total,
    String(stamps.length * spacing + carried),
    String(total),
  )

  // Back and forth within less than one spacing: straight-line distance from
  // the last stamp never reaches `spacing`, but the path keeps travelling,
  // so stamps keep landing — one per `spacing` of travel.
  let wiggleCarried = 0
  let wiggleStamps = 0
  let wiggleTravel = 0
  const ends: Vector2[] = [
    { x: 0, y: 0 },
    { x: spacing * 0.8, y: 0 },
  ]
  for (let i = 0; i < 20; i++) {
    const a = ends[i % 2]!
    const b = ends[(i + 1) % 2]!
    const placement = placeStamps(a, b, spacing, wiggleCarried)
    wiggleStamps += placement.stamps.length
    wiggleCarried = placement.carried
    wiggleTravel += spacing * 0.8
  }
  check(
    'back-and-forth within one spacing keeps stamping',
    wiggleStamps === Math.floor(wiggleTravel / spacing + 1e-9),
    String(wiggleStamps),
    String(Math.floor(wiggleTravel / spacing + 1e-9)),
  )

  // Stamp bitmap: hard disc (hardness 1) vs soft gradient (hardness 0).
  const hard = makeBrushStamp(10, 1, '#ff0000')
  check(
    'hard stamp canvas is ceil(2·r)²',
    passSize(hard, 20, 20),
    `${hard.width}×${hard.height}`,
    '20×20',
  )
  const hardCenter = pixel(hard, 10, 10)
  const hardCorner = pixel(hard, 0, 0)
  check(
    'hard stamp: opaque center, transparent corner',
    hardCenter[3] === 255 && hardCorner[3] === 0,
    `center a=${hardCenter[3]}, corner a=${hardCorner[3]}`,
    'center a=255, corner a=0',
  )

  const soft = makeBrushStamp(10, 0, '#ff0000')
  const softCenter = pixel(soft, 10, 10)
  const softEdge = pixel(soft, 10, 19) // radius edge, y = center + 9
  check(
    'soft stamp: center alpha > edge alpha',
    softCenter[3] > softEdge[3] && softEdge[3] < 255,
    `center a=${softCenter[3]}, edge a=${softEdge[3]}`,
    'center > edge < 255',
  )
  check(
    'getBrushStamp reuses one bitmap per key',
    getBrushStamp(10, 1, '#ff0000') === getBrushStamp(10, 1, '#ff0000'),
    'same bitmap instance',
    'same bitmap instance',
  )

  return results
}

function passSize(canvas: HTMLCanvasElement, width: number, height: number): boolean {
  return canvas.width === width && canvas.height === height
}

function pixel(canvas: HTMLCanvasElement, x: number, y: number): [number, number, number, number] {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D context unavailable')
  const data = ctx.getImageData(x, y, 1, 1).data
  return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 0]
}

export function runBrushStampSelfCheck(): CheckResult[] {
  const results = stampFixtures()
  logResults('brush-stamp', results)
  return results
}

// ---------------------------------------------------------------------------
// Shared reporting
// ---------------------------------------------------------------------------

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const status = result.pass ? 'PASS' : 'FAIL'
    const message = `[${label}] ${status} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} fixtures within 1e-6`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}
