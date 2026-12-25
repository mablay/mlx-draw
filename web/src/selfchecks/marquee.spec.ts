// src/selfchecks/marquee.spec.ts
//
// Dev-only self-check for the select tool's marquee hit testing:
// `hitTestSprites` in both modes.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// hitTestSprites is pure (rect + sprite list → ids), so unlike the other
// self-checks this one touches no stores and needs no snapshot/restore.
// Asserts:
//  - intersect mode (default): partial overlap, edge-touch (edge-inclusive
//    on all four sides), outside.
//  - enclose mode: fully inside, partial overlap rejected, edge-touch
//    counts as enclosed, sprite larger than the rect rejected, rotated
//    sprite hit-tested on its world bbox (rotation ignored — the
//    documented v1 limitation), non-uniform scale folding into the bbox.
//  - degenerate rects (zero width and/or height) hit nothing in either
//    mode.

import type { CanvasSprite, SpriteId, Transform } from '@/types/canvas'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import { hitTestSprites, type MarqueeRect } from '@/composables/useMarquee'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void) => void

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return (name, fn) => {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: throwMessage(error),
        expected: 'pass',
      })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}

let spriteCounter = 0

/** A real CanvasSprite whose composite is `width × height` and whose world
 * bbox starts at (x, y) — exactly what hitTestSprites reads. */
function makeSprite(
  label: string,
  x: number,
  y: number,
  width = 64,
  height = 64,
  transform: Partial<Transform> = {},
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  spriteCounter++
  return {
    id: `marquee-spec-${label}-${spriteCounter}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: { ...identityTransform(), ...transform, x, y },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

/** A marquee dragged from (x0, y0) to (x1, y1) — any corner order. */
function marqueeRect(x0: number, y0: number, x1: number, y1: number): MarqueeRect {
  return { start: { x: x0, y: y0 }, current: { x: x1, y: y1 } }
}

export function runMarqueeSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- intersect (default mode) -------------------------------------------

  assert('intersect: partial overlap hits', () => {
    const sprite = makeSprite('i-partial', 50, 50)
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [sprite]),
      [sprite.id],
      'overlapping bbox hit',
    )
  })

  assert('intersect: edge-touch counts on every side (edge-inclusive)', () => {
    const right = makeSprite('i-edge-right', 100, 0) // left === maxX
    const bottom = makeSprite('i-edge-bottom', 0, 100) // top === maxY
    const left = makeSprite('i-edge-left', -64, 0) // right === minX
    const topEdge = makeSprite('i-edge-top', 0, -64) // bottom === minY
    const ids = hitTestSprites(marqueeRect(0, 0, 100, 100), [right, bottom, left, topEdge])
    expectEq(ids, [right.id, bottom.id, left.id, topEdge.id], 'all four edge touches hit')
  })

  assert('intersect: fully outside rejected', () => {
    const outside = makeSprite('i-outside', 200, 200)
    const far = makeSprite('i-far', -500, -500)
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [outside, far]),
      [],
      'no hits outside the rect',
    )
  })

  // -- enclose mode ---------------------------------------------------------

  assert('enclose: fully inside hits', () => {
    const inside = makeSprite('e-inside', 10, 10)
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [inside], 'enclose'),
      [inside.id],
      'bbox fully inside hit',
    )
  })

  assert('enclose: partial overlap rejected', () => {
    const partial = makeSprite('e-partial', 50, 50)
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [partial], 'enclose'),
      [],
      'bbox crossing an edge is not enclosed',
    )
  })

  assert('enclose: edge-touch counts as enclosed (edge-inclusive)', () => {
    const maxEdges = makeSprite('e-edge-max', 36, 36) // right === maxX, bottom === maxY
    const minEdges = makeSprite('e-edge-min', 0, 0) // left === minX, top === minY
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [maxEdges, minEdges], 'enclose'),
      [maxEdges.id, minEdges.id],
      'sprites flush with the rect edges are enclosed',
    )
  })

  assert('enclose: sprite larger than the rect rejected', () => {
    const big = makeSprite('e-big', -10, -10, 200, 200)
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [big], 'enclose'),
      [],
      'a rect inside a sprite does not enclose the sprite',
    )
  })

  assert('enclose: rotated sprite tested on its world bbox (rotation ignored)', () => {
    // The v1 limitation: hit testing is axis-aligned on the unrotated world
    // bbox — a 45°-rotated sprite is enclosed iff that bbox is enclosed,
    // regardless of where its rotated quad actually is.
    const rotated = makeSprite('e-rotated', 10, 10, 64, 64, { rotation: 45 })
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 100, 100), [rotated], 'enclose'),
      [rotated.id],
      'enclosure follows the bbox, not the rotated quad',
    )
  })

  assert('enclose: non-uniform scale folds into the world bbox', () => {
    const wide = makeSprite('e-scaled', 0, 0, 64, 64, { scaleX: 2 }) // bbox [0..128]
    const narrow = makeSprite('e-unscaled', 0, 0, 64, 64) // bbox [0..64]
    const rect = marqueeRect(100, 0, 110, 64)
    expectEq(
      hitTestSprites(rect, [wide, narrow], 'enclose'),
      [],
      'neither bbox fits inside the small rect',
    )
    expectEq(
      hitTestSprites(marqueeRect(0, 0, 128, 64), [wide, narrow], 'enclose'),
      [wide.id, narrow.id],
      'the wider bbox encloses at its exact right edge',
    )
  })

  // -- degenerate rects ------------------------------------------------------

  assert('degenerate rect (zero width/height): no hits in either mode', () => {
    const sprite = makeSprite('d-sprite', 0, 0)
    const zeroWidth = marqueeRect(50, 50, 50, 100)
    const zeroHeight = marqueeRect(50, 50, 100, 50)
    const point = marqueeRect(50, 50, 50, 50)
    for (const mode of ['intersect', 'enclose'] as const) {
      expectEq(hitTestSprites(zeroWidth, [sprite], mode), [], `zero width, ${mode}`)
      expectEq(hitTestSprites(zeroHeight, [sprite], mode), [], `zero height, ${mode}`)
      expectEq(hitTestSprites(point, [sprite], mode), [], `zero area, ${mode}`)
    }
  })

  logResults('marquee', results)
  return results
}
