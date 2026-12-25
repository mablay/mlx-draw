// vlm/expandDescribe.ts
//
// Describe in Expand mode: two closed questions over the flattened sprite,
// one for its medium and one for its light, each answered with exactly one
// entry of a fixed list. The prompt starts with what matched, so the user
// goes on to describe what fills the new area. Free descriptions name the
// sprite's subject, and a named subject is drawn again in the new area;
// closed lists keep the prompt to the style and light the new area must
// share. (@doc docs/frontend/expand.md#describe)
//
// Pure: no transport and no state. The Generation Panel asks both
// questions through the VLM client and applies the result.

/** The media the medium question offers, in the order it lists them. */
export const EXPAND_MEDIA = [
  'photo',
  'flat 2D vector illustration',
  'cartoon illustration',
  'anime illustration',
  '3D render',
  'oil painting',
  'watercolour painting',
  'pencil drawing',
  'pixel art',
] as const

/** The lights the light question offers, in the order it lists them. */
export const EXPAND_LIGHTS = [
  'soft natural daylight',
  'bright direct sunlight',
  'even studio light',
  'warm indoor light',
  'golden evening light',
  'overcast light',
  'night light',
  'flat even light',
] as const

function closedQuestion(subject: string, options: readonly string[]): string {
  return (
    `Which ${subject}? Answer with exactly one of these, copied word for word, ` +
    `and nothing else: ${options.join('; ')}.`
  )
}

/** The medium question, as sent to the VLM. */
export const EXPAND_MEDIUM_QUESTION = closedQuestion('medium is this image made in', EXPAND_MEDIA)

/** The light question, as sent to the VLM. */
export const EXPAND_LIGHT_QUESTION = closedQuestion('light lights this image', EXPAND_LIGHTS)

/**
 * The list entry `answer` names, or null when it names none: compared
 * case-insensitively after trimming and dropping trailing punctuation.
 */
export function matchClosedAnswer<T extends string>(
  answer: string,
  options: readonly T[],
): T | null {
  const normalized = answer
    .trim()
    .replace(/[\p{P}\s]+$/u, '')
    .toLowerCase()
  return options.find((option) => option.toLowerCase() === normalized) ?? null
}

/**
 * The prompt start from the two answers: `"<medium>, <light>, "` with only
 * the parts that matched their list, or null when neither did.
 */
export function expandDescribePrompt(mediumAnswer: string, lightAnswer: string): string | null {
  const parts = [
    matchClosedAnswer(mediumAnswer, EXPAND_MEDIA),
    matchClosedAnswer(lightAnswer, EXPAND_LIGHTS),
  ].filter((part) => part !== null)
  return parts.length === 0 ? null : parts.map((part) => `${part}, `).join('')
}
