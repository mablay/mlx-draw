// src/selfchecks/expand-describe.spec.ts
//
// Self-check fixtures for Describe in Expand mode: the two closed questions
// list every entry of their list, an answer matches its list
// case-insensitively after trimming and dropping trailing punctuation, an
// answer not on the list is dropped, and the prompt start holds only what
// matched (nothing matched gives none).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CheckResult } from './sizes.spec'
import {
  EXPAND_LIGHTS,
  EXPAND_LIGHT_QUESTION,
  EXPAND_MEDIA,
  EXPAND_MEDIUM_QUESTION,
  expandDescribePrompt,
  matchClosedAnswer,
} from '@/vlm/expandDescribe'

export function runExpandDescribeSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  check('nine media', EXPAND_MEDIA.length, 9)
  check('eight lights', EXPAND_LIGHTS.length, 8)
  check(
    'the medium question lists every medium',
    EXPAND_MEDIA.every((m) => EXPAND_MEDIUM_QUESTION.includes(m)),
    true,
  )
  check(
    'the light question lists every light',
    EXPAND_LIGHTS.every((l) => EXPAND_LIGHT_QUESTION.includes(l)),
    true,
  )

  check('an exact answer matches', matchClosedAnswer('photo', EXPAND_MEDIA), 'photo')
  check(
    'case is ignored, the list spelling is kept',
    matchClosedAnswer('3d Render', EXPAND_MEDIA),
    '3D render',
  )
  check(
    'surrounding space is trimmed',
    matchClosedAnswer('  Watercolour painting \n', EXPAND_MEDIA),
    'watercolour painting',
  )
  check(
    'trailing punctuation is dropped',
    matchClosedAnswer('Golden evening light.', EXPAND_LIGHTS),
    'golden evening light',
  )
  check(
    'several trailing marks are dropped',
    matchClosedAnswer('overcast light!".', EXPAND_LIGHTS),
    'overcast light',
  )
  check(
    'an answer not on the list is dropped',
    matchClosedAnswer('watercolor painting', EXPAND_MEDIA),
    null,
  )
  check(
    'a longer answer is not on the list',
    matchClosedAnswer('a photo of a woman', EXPAND_MEDIA),
    null,
  )
  check(
    "one list's entry does not match the other",
    matchClosedAnswer('photo', EXPAND_LIGHTS),
    null,
  )
  check(
    'every entry matches itself',
    [...EXPAND_MEDIA, ...EXPAND_LIGHTS].every(
      (entry) =>
        matchClosedAnswer(entry.toUpperCase(), [...EXPAND_MEDIA, ...EXPAND_LIGHTS]) === entry,
    ),
    true,
  )

  check(
    'both matched',
    expandDescribePrompt('Oil painting.', 'warm indoor light'),
    'oil painting, warm indoor light, ',
  )
  check('only the medium matched', expandDescribePrompt('pixel art', 'moonlight'), 'pixel art, ')
  check('only the light matched', expandDescribePrompt('a collage', 'Night light'), 'night light, ')
  check('nothing matched gives no prompt', expandDescribePrompt('collage', 'neon'), null)

  return results
}
