// e2e/agent-vlm-scenes.ts
//
// Pure data for the agent VLM quality gate: the synthetic scenes, the 21
// closed-label probes and the six open-ended scenes. Scenes are built from
// axis-aligned solid rectangles only, so the rasters (and therefore the
// capture and VLM-input hashes) are exact and platform independent; the
// expected answers are known by construction, never derived from a render.

export interface SceneRect {
  /** Sprite-local rectangle, in native pixels. */
  x: number
  y: number
  width: number
  height: number
  color: string
}

export interface SceneSprite {
  id: string
  width: number
  height: number
  /** World position of the sprite's top-left corner. */
  x: number
  y: number
  visible?: boolean
  rects: SceneRect[]
}

/** Sprites in z-order, bottom first. */
export interface Scene {
  id: string
  sprites: SceneSprite[]
}

export type ProbeCapture =
  | { kind: 'document-fitted' }
  | { kind: 'sprite'; spriteId: string }
  | { kind: 'region'; rect: { x: number; y: number; width: number; height: number } }

export interface Probe {
  id: string
  scene: string
  capture: ProbeCapture
  question: string
  /** The closed label set; exactly one must appear in the answer. */
  labels: string[]
  expected: string
}

export interface OpenScene {
  id: string
  scene: string
  capture: ProbeCapture
  question: string
  /** Every fact must be matched by at least one of its alternatives. */
  requiredFacts: { fact: string; anyOf: string[] }[]
  /** Any match is a hallucination (case-insensitive, whole-word patterns). */
  prohibited: string[]
}

const RED = 'rgb(224, 32, 32)'
const GREEN = 'rgb(32, 160, 48)'
const BLUE = 'rgb(32, 80, 224)'
const YELLOW = 'rgb(240, 208, 32)'
const BLACK = 'rgb(0, 0, 0)'
const WHITE = 'rgb(255, 255, 255)'

function solid(
  id: string,
  width: number,
  height: number,
  x: number,
  y: number,
  color: string,
  visible = true,
): SceneSprite {
  return { id, width, height, x, y, visible, rects: [{ x: 0, y: 0, width, height, color }] }
}

export const SCENES: Scene[] = [
  { id: 'single-red', sprites: [solid('red', 256, 256, 0, 0, RED)] },
  {
    id: 'left-right',
    sprites: [
      // Opaque white backdrop: a 40 px margin on every side of the fitted capture.
      solid('backdrop', 560, 240, -40, -40, WHITE),
      solid('red', 160, 160, 0, 0, RED),
      solid('blue', 160, 160, 320, 0, BLUE),
    ],
  },
  {
    // Diagonal placement keeps the fitted capture roughly square, so the
    // shapes stay squares instead of filling the frame as stripes.
    id: 'diagonal',
    sprites: [
      // Opaque white backdrop: a 40 px margin on every side of the fitted capture.
      solid('backdrop', 480, 480, -40, -40, WHITE),
      solid('red', 160, 160, 0, 0, RED),
      solid('blue', 160, 160, 240, 240, BLUE),
    ],
  },
  {
    id: 'big-small',
    sprites: [solid('green', 240, 240, 0, 0, GREEN), solid('yellow', 80, 80, 320, 80, YELLOW)],
  },
  {
    id: 'top-bottom',
    sprites: [solid('red', 160, 160, 0, 0, RED), solid('blue', 160, 160, 0, 280, BLUE)],
  },
  {
    // The black bar runs behind the red square: it vanishes under it and
    // reappears on the far side, while the square stays whole.
    id: 'occlusion',
    sprites: [
      // Opaque white backdrop: gives the fitted capture a 40 px margin on every side.
      solid('backdrop', 380, 180, -40, 30, WHITE),
      solid('bar', 300, 40, 0, 100, BLACK),
      solid('red', 100, 100, 100, 70, RED),
    ],
  },
  {
    id: 'quadrants',
    sprites: [
      solid('red', 128, 128, 0, 0, RED),
      solid('green', 128, 128, 160, 0, GREEN),
      solid('blue', 128, 128, 0, 160, BLUE),
      solid('yellow', 128, 128, 160, 160, YELLOW),
    ],
  },
  {
    id: 'bars',
    sprites: [solid('tall', 40, 240, 0, 0, BLACK), solid('wide', 300, 60, 120, 90, BLACK)],
  },
  {
    id: 'hidden',
    sprites: [solid('red', 200, 200, 0, 0, RED, false), solid('green', 200, 200, 280, 0, GREEN)],
  },
  {
    id: 'stripes',
    sprites: [
      solid('s1', 300, 80, 0, 0, RED),
      solid('s2', 300, 80, 0, 80, GREEN),
      solid('s3', 300, 80, 0, 160, BLUE),
    ],
  },
  {
    id: 'bar-on-yellow',
    sprites: [solid('field', 320, 220, 0, 0, YELLOW), solid('bar', 40, 180, 140, 20, BLACK)],
  },
]

function colorQuestion(where: string): string {
  return `What color is ${where}? Answer with exactly one word: red, green, blue, yellow or black.`
}
const COLORS = ['red', 'green', 'blue', 'yellow', 'black']
const DOC: ProbeCapture = { kind: 'document-fitted' }

export const PROBES: Probe[] = [
  // Colors.
  {
    id: 'color-document',
    scene: 'single-red',
    capture: DOC,
    question: colorQuestion('the square'),
    labels: COLORS,
    expected: 'red',
  },
  {
    id: 'color-sprite',
    scene: 'left-right',
    capture: { kind: 'sprite', spriteId: 'blue' },
    question: colorQuestion('the square'),
    labels: COLORS,
    expected: 'blue',
  },
  {
    id: 'color-small-sprite',
    scene: 'big-small',
    capture: { kind: 'sprite', spriteId: 'yellow' },
    question: colorQuestion('the square'),
    labels: COLORS,
    expected: 'yellow',
  },
  {
    id: 'color-visible-only',
    scene: 'hidden',
    capture: DOC,
    question: colorQuestion('the square'),
    labels: COLORS,
    expected: 'green',
  },
  // Counts.
  {
    id: 'count-four',
    scene: 'quadrants',
    capture: DOC,
    question:
      'Count the separate squares in this image. Answer with exactly one word: one, two, three or four.',
    labels: ['one', 'two', 'three', 'four'],
    expected: 'four',
  },
  {
    id: 'count-hidden',
    scene: 'hidden',
    capture: DOC,
    question:
      'Count the separate squares in this image. Answer with exactly one word: one, two, three or four.',
    labels: ['one', 'two', 'three', 'four'],
    expected: 'one',
  },
  // Relative position.
  {
    id: 'position-left',
    scene: 'left-right',
    capture: DOC,
    question: 'Which square is on the left? Answer with exactly one word: red or blue.',
    labels: ['red', 'blue'],
    expected: 'red',
  },
  {
    id: 'position-right',
    scene: 'left-right',
    capture: DOC,
    question: 'Which square is on the right? Answer with exactly one word: red or blue.',
    labels: ['red', 'blue'],
    expected: 'blue',
  },
  {
    id: 'position-top',
    scene: 'top-bottom',
    capture: DOC,
    question: 'Which square is at the top? Answer with exactly one word: red or blue.',
    labels: ['red', 'blue'],
    expected: 'red',
  },
  {
    id: 'position-bottom',
    scene: 'top-bottom',
    capture: DOC,
    question: 'Which square is at the bottom? Answer with exactly one word: red or blue.',
    labels: ['red', 'blue'],
    expected: 'blue',
  },
  {
    id: 'position-top-left',
    scene: 'quadrants',
    capture: DOC,
    question: colorQuestion('the square in the top-left corner'),
    labels: COLORS,
    expected: 'red',
  },
  {
    id: 'position-top-right',
    scene: 'quadrants',
    capture: DOC,
    question: colorQuestion('the square in the top-right corner'),
    labels: COLORS,
    expected: 'green',
  },
  {
    id: 'position-bottom-right',
    scene: 'quadrants',
    capture: DOC,
    question: colorQuestion('the square in the bottom-right corner'),
    labels: COLORS,
    expected: 'yellow',
  },
  {
    id: 'position-bottom-left',
    scene: 'quadrants',
    capture: DOC,
    question: colorQuestion('the square in the bottom-left corner'),
    labels: COLORS,
    expected: 'blue',
  },
  // Relative size and shape.
  {
    id: 'size-bigger',
    scene: 'big-small',
    capture: DOC,
    question: 'Which square is bigger? Answer with exactly one word: green or yellow.',
    labels: ['green', 'yellow'],
    expected: 'green',
  },
  {
    id: 'size-smaller',
    scene: 'big-small',
    capture: DOC,
    question: 'Which square is smaller? Answer with exactly one word: green or yellow.',
    labels: ['green', 'yellow'],
    expected: 'yellow',
  },
  {
    id: 'shape-wide',
    scene: 'bars',
    capture: { kind: 'sprite', spriteId: 'wide' },
    question: 'Is this rectangle wider than it is tall? Answer with exactly one word: yes or no.',
    labels: ['yes', 'no'],
    expected: 'yes',
  },
  // Occlusion.
  {
    id: 'occlusion-front',
    scene: 'occlusion',
    capture: DOC,
    question:
      'A black bar passes behind a square. What color is the object in front? Answer with exactly one word: red or black.',
    labels: ['red', 'black'],
    expected: 'red',
  },
  // Crops.
  {
    id: 'crop-bar-only',
    scene: 'occlusion',
    capture: { kind: 'region', rect: { x: 0, y: 100, width: 80, height: 40 } },
    question: colorQuestion('the shape'),
    labels: COLORS,
    expected: 'black',
  },
  {
    id: 'crop-red-only',
    scene: 'occlusion',
    capture: { kind: 'region', rect: { x: 110, y: 80, width: 80, height: 80 } },
    question: colorQuestion('the shape'),
    labels: COLORS,
    expected: 'red',
  },
  {
    id: 'crop-quadrant',
    scene: 'quadrants',
    capture: { kind: 'region', rect: { x: 0, y: 160, width: 128, height: 128 } },
    question: colorQuestion('the square'),
    labels: COLORS,
    expected: 'blue',
  },
]

const DESCRIBE =
  'Describe this image in detail: list every shape, its color and where it is placed.'

export const OPEN_SCENES: OpenScene[] = [
  {
    id: 'open-left-right',
    scene: 'left-right',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'a red square', anyOf: ['red'] },
      { fact: 'a blue square', anyOf: ['blue'] },
      { fact: 'two squares', anyOf: ['two', '2'] },
    ],
    prohibited: ['green', 'yellow', 'circle', 'triangle', 'text', 'person', 'face'],
  },
  {
    id: 'open-quadrants',
    scene: 'quadrants',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'red', anyOf: ['red'] },
      { fact: 'green', anyOf: ['green'] },
      { fact: 'blue', anyOf: ['blue'] },
      { fact: 'yellow', anyOf: ['yellow'] },
      { fact: 'four squares', anyOf: ['four', '4'] },
    ],
    prohibited: ['circle', 'triangle', 'text', 'person', 'face', 'black'],
  },
  {
    id: 'open-occlusion',
    scene: 'occlusion',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'black', anyOf: ['black', 'dark'] },
      { fact: 'red', anyOf: ['red'] },
    ],
    prohibited: ['green', 'blue', 'yellow', 'circle', 'triangle', 'text', 'person', 'face'],
  },
  {
    id: 'open-bar-on-yellow',
    scene: 'bar-on-yellow',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'yellow', anyOf: ['yellow'] },
      { fact: 'black', anyOf: ['black', 'dark'] },
      { fact: 'a vertical bar', anyOf: ['vertical', 'tall', 'bar', 'stripe', 'line'] },
    ],
    prohibited: ['red', 'blue', 'green', 'circle', 'triangle', 'text', 'person', 'face'],
  },
  {
    id: 'open-stripes',
    scene: 'stripes',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'red', anyOf: ['red'] },
      { fact: 'green', anyOf: ['green'] },
      { fact: 'blue', anyOf: ['blue'] },
    ],
    prohibited: ['yellow', 'black', 'circle', 'triangle', 'text', 'person', 'face'],
  },
  {
    id: 'open-big-small',
    scene: 'big-small',
    capture: DOC,
    question: DESCRIBE,
    requiredFacts: [
      { fact: 'green', anyOf: ['green'] },
      { fact: 'yellow', anyOf: ['yellow'] },
      { fact: 'size difference', anyOf: ['large', 'larger', 'big', 'bigger', 'small', 'smaller'] },
    ],
    prohibited: ['red', 'blue', 'circle', 'triangle', 'text', 'person', 'face'],
  },
]
