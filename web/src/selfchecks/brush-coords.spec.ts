// src/selfchecks/brush-coords.spec.ts
//
// Self-check fixtures for the brush coordinate transforms and the shape of a stroke.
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
import { beginLocalStroke } from '@/tools/brush-stroke'
import { createRasterSurface } from '@/canvas/raster'
import type { BrushSettings } from '@/types/brush'
import type { RasterSurface, SpriteId } from '@/types/canvas'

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

  // Rotation + non-uniform scale — the exact footprint of a dab under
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
// Step 2 — stroke coverage fixtures
// ---------------------------------------------------------------------------

const RASTER = 160

/** The full-strength picture of a stroke through `batches`, each fed in one call. */
function strokeScratch(hardness: number, start: Vector2, ...batches: Vector2[][]): RasterSurface {
  // Radius 40 px.
  const settings: BrushSettings = { sizeRatio: 0.5, hardness, opacity: 1 }
  const rasterizer = beginLocalStroke(
    { kind: 'sprite-alpha', spriteId: 'brush-coverage-spec' as SpriteId, mode: 'reveal' },
    settings,
    '',
    createRasterSurface(RASTER, RASTER),
    start,
  )
  for (const batch of batches) rasterizer.addPoints(batch)
  return rasterizer.scratch
}

/** Alpha down one pixel column. */
function column(surface: RasterSurface, x: number): number[] {
  const { data } = surface.ctx.getImageData(x, 0, 1, surface.height)
  return Array.from({ length: surface.height }, (_, y) => data[y * 4 + 3] ?? 0)
}

function largestDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let largest = 0
  for (let i = 0; i < a.length; i++) largest = Math.max(largest, Math.abs(a[i]! - b[i]!))
  return largest
}

function bytes(surface: RasterSurface): Uint8ClampedArray {
  return surface.ctx.getImageData(0, 0, surface.width, surface.height).data
}

function coverageFixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  const start = { x: 50.5, y: 80.5 }
  const end = { x: 110.5, y: 80.5 }
  const dense = Array.from({ length: 121 }, (_, i) => ({ x: 50.5 + i / 2, y: 80.5 }))

  for (const hardness of [0, 0.4, 0.8, 1]) {
    const dab = column(strokeScratch(hardness, { x: 80.5, y: 80.5 }), 80)
    const label = `hardness ${hardness}`

    const line = largestDifference(column(strokeScratch(hardness, start, [end]), 80), dab)
    check(`${label}: a stroke has the cross-section of a dab`, line === 0, String(line), '0')

    const slow = largestDifference(column(strokeScratch(hardness, start, dense), 80), dab)
    check(`${label}: many close points add nothing`, slow === 0, String(slow), '0')

    // Halfway down the falloff: a second pass adds less than a second stroke
    // would, further passes keep adding, and nothing grows past the rim.
    const y = Math.round(80 + 20 * (1 + hardness))
    const passes = (count: number) =>
      column(
        strokeScratch(
          hardness,
          start,
          Array.from({ length: count }, (_, i) => (i % 2 === 0 ? end : start)),
        ),
        80,
      )
    const once = dab[y]!
    const twice = passes(2)
    const often = passes(8)
    const secondStroke = once + (once * (255 - once)) / 255
    const values = [once, twice[y], often[y], Math.round(secondStroke)].join(',')
    if (hardness === 1) {
      const rub = largestDifference(often, dab)
      check(`${label}: rubbing adds nothing to a hard brush`, rub === 0, String(rub), '0')
    } else {
      check(
        `${label}: rubbing builds up a little`,
        twice[y]! > once && twice[y]! < secondStroke && often[y]! > twice[y]!,
        values,
        'one pass < two passes < second stroke, two passes < eight passes',
      )
      const widened = often.some(
        (alpha, row) => alpha > 0 && dab[row] === 0 && dab[row + 1] === 0 && dab[row - 1] === 0,
      )
      check(`${label}: rubbing does not widen the stroke`, !widened, String(widened), 'false')
    }
  }

  // The falloff itself: linear from the centre to the radius (40 px).
  const soft = column(strokeScratch(0, { x: 80.5, y: 80.5 }), 80)
  const profile = [soft[80], soft[90], soft[100], soft[110], soft[120]].join(',')
  check(
    'hardness 0 falls off linearly',
    profile === '255,191,128,64,0',
    profile,
    '255,191,128,64,0',
  )

  const hard = column(strokeScratch(1, { x: 80.5, y: 80.5 }), 80)
  const edge = [hard[80], hard[119], hard[121]].join(',')
  check('hardness 1 is solid up to the edge', edge === '255,255,0', edge, '255,255,0')

  // A bent path fed point by point equals the same path fed at once.
  const bent = [
    { x: 70.2, y: 30.7 },
    { x: 71.1, y: 31.9 },
    { x: 120.8, y: 90.3 },
    { x: 60.4, y: 121.6 },
  ]
  const batches = largestDifference(
    bytes(strokeScratch(0.3, start, bent)),
    bytes(strokeScratch(0.3, start, ...bent.map((point) => [point]))),
  )
  check('batching of points changes nothing', batches === 0, String(batches), '0')

  return results
}

export function runBrushCoverageSelfCheck(): CheckResult[] {
  const results = coverageFixtures()
  logResults('brush-coverage', results)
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
