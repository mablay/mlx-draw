// src/selfchecks/quality.spec.ts
//
// Self-check fixtures for redraw's start point and effort math.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// The legacy-equivalent Retain % values are the share of the source signal
// kept at each entry of the fixed 8-step schedule; auto effort there must
// be the steps that schedule has left (the backend pins the same
// equivalence in tests/test_schedules.py).

import {
  autoEffort,
  clampEffort,
  redrawSchedule,
  schedule,
  startSigmaForRetain,
} from '@/backend/quality'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const LEGACY_RETAIN = [7, 13, 25, 45, 70, 89, 97, 99]

export function runQualitySelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    results.push({
      name,
      pass: actual === expected,
      actual: String(actual),
      expected: String(expected),
    })
  }

  LEGACY_RETAIN.forEach((retain, index) => {
    check(`auto effort at retain ${retain}%`, autoEffort(retain), schedule.steps - index)
  })
  check('retain 0 starts at sigma max', startSigmaForRetain(0), startSigmaForRetain(5))
  check(
    'retain 25 start sigma is √15',
    startSigmaForRetain(25).toFixed(6),
    Math.sqrt(15).toFixed(6),
  )
  check('retain clamps at 99', startSigmaForRetain(150), startSigmaForRetain(99))
  check('effort blank stays auto', clampEffort(undefined), undefined)
  check('effort clamps low', clampEffort(0), 1)
  check('effort clamps high', clampEffort(99), 20)

  const custom = redrawSchedule(89, 8)
  check('explicit effort sets the steps', custom.schedule.steps, 8)
  check(
    'explicit effort keeps the floor',
    custom.schedule.timestep_offset,
    schedule.timestep_offset,
  )
  check('auto effort at 89% is 3 steps', redrawSchedule(89, undefined).effort, 3)
  check('the fixed schedule is not mutated', schedule.steps, 8)

  for (const result of results) {
    const message = `[quality] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  return results
}
