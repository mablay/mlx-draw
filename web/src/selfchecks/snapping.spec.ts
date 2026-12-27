// src/selfchecks/snapping.spec.ts
//
// Self-check fixtures for one-axis snapping: the nearest target within the
// tolerance wins, nothing beyond it does, and the tolerance is the same
// distance on screen at every zoom and scale.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CheckResult } from './sizes.spec'
import { snapToNearest, snapTolerance } from '@/canvas/snapping'

export function runSnappingSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  check('the nearest of several targets wins', snapToNearest(11, [0, 8, 12, 20], 5), 12)
  check('order does not matter', snapToNearest(11, [20, 12, 8, 0], 5), 12)
  check('of two equally near targets the first wins', snapToNearest(10, [8, 12], 5), 8)
  check('a target exactly at the tolerance is hit', snapToNearest(5, [0], 5), 0)
  check('a target beyond the tolerance is not', snapToNearest(5.1, [0], 5), null)
  check('no targets', snapToNearest(5, [], 5), null)
  check('no tolerance still hits an exact match', snapToNearest(5, [5], 0), 5)
  check('zooming in shortens the tolerance', [snapTolerance(1), snapTolerance(4)], [8, 2])
  check('the scale counts, mirrored or not', [snapTolerance(1, 2), snapTolerance(1, -2)], [4, 4])
  check('an axis without extent on screen never snaps', snapTolerance(1, 0), 0)
  return results
}
