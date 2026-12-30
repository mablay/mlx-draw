// src/selfchecks/quality.spec.ts
//
// Self-check fixtures for redraw's start point and effort math.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { redrawSchedule, resolveEffort, schedule, startSigmaForRetain } from '@/backend/quality'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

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

  check('retain 0 starts at sigma max', startSigmaForRetain(0), startSigmaForRetain(5))
  check(
    'retain 25 start sigma is √15',
    startSigmaForRetain(25).toFixed(6),
    Math.sqrt(15).toFixed(6),
  )
  check('retain clamps at 99', startSigmaForRetain(150), startSigmaForRetain(99))
  check('a missing effort is 4 steps', resolveEffort(undefined), 4)
  check('effort clamps low', resolveEffort(0), 1)
  check('effort clamps high', resolveEffort(99), 12)

  const custom = redrawSchedule(89, 8)
  check('explicit effort sets the steps', custom.schedule.steps, 8)
  check(
    'explicit effort keeps the floor',
    custom.schedule.timestep_offset,
    schedule.timestep_offset,
  )
  check(
    'the default does not follow retain',
    [0, 30, 89].every((retain) => redrawSchedule(retain, undefined).effort === 4),
    true,
  )

  for (const result of results) {
    const message = `[quality] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  return results
}
