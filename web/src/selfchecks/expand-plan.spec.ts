// src/selfchecks/expand-plan.spec.ts
//
// Self-check fixtures for Expand's render planner and its frame state: an
// axis without extension lands exactly on the grid with no surplus; the
// surplus goes only to extended sides, split by extension; both axes; the
// kept window covers the frame; the render stays inside the size contract
// at about one megapixel; the refusals, the readout and the warnings; the
// frame store's rounding and its reset on selection change.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import { ALIGNMENT, isValidDims } from '@/backend/sizes'
import {
  LOW_DETAIL_THRESHOLD,
  MAX_RENDER_AREA,
  MIN_RENDER_SIDE,
  NARROW_FRAME_ASPECT,
  expandRefusalMessage,
  expandWarningMessage,
  planExpand,
  sanitizeExtension,
  type ExpandPlan,
} from '@/canvas/expandPlan'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useSessionState } from '@/composables/useSessionState'
import type { SpriteId, SpriteMargins } from '@/types/canvas'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const MP = 1024 * 1024
const TOLERANCE = 1e-6

function margins(patch: Partial<SpriteMargins>): SpriteMargins {
  return { left: 0, top: 0, right: 0, bottom: 0, ...patch }
}

function planOf(width: number, height: number, extension: Partial<SpriteMargins>): ExpandPlan {
  const result = planExpand(width, height, extension)
  if (!result.ok) throw new Error(`expected a plan, got the refusal ${result.reason}`)
  return result.plan
}

/** The surplus a plan gives each side, in render px. */
function surplus(plan: ExpandPlan): SpriteMargins {
  const { renderMargins: r, extension: e, scale: s } = plan
  return {
    left: (r.left - e.left) * s,
    top: (r.top - e.top) * s,
    right: (r.right - e.right) * s,
    bottom: (r.bottom - e.bottom) * s,
  }
}

function near(a: number, b: number, tolerance = TOLERANCE): boolean {
  return Math.abs(a - b) <= tolerance
}

/** Whether a plan's window covers the frame and lies inside the render. */
function windowCoversFrame(plan: ExpandPlan, width: number, height: number): boolean {
  const { window: w, windowClear: c, render, scale, extension: e } = plan
  const sur = surplus(plan)
  const frameW = (width + e.left + e.right) * scale
  const frameH = (height + e.top + e.bottom) * scale
  const integers = [w.x, w.y, w.width, w.height].every(Number.isInteger)
  const inside = w.x >= 0 && w.y >= 0 && w.x + w.width <= render.width
  const insideY = w.y + w.height <= render.height
  const coversX = w.x <= sur.left + TOLERANCE && w.x + w.width >= sur.left + frameW - TOLERANCE
  const coversY = w.y <= sur.top + TOLERANCE && w.y + w.height >= sur.top + frameH - TOLERANCE
  const tight =
    near(w.width - c.left - c.right, frameW, 1e-4) &&
    near(w.height - c.top - c.bottom, frameH, 1e-4) &&
    [c.left, c.top, c.right, c.bottom].every((v) => v >= 0 && v < 1)
  return integers && inside && insideY && coversX && coversY && tight
}

export function runExpandPlanSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  // One axis extended (right only): the height lands exactly on the grid
  // with no surplus; the width's surplus goes to the right alone.
  {
    const plan = planOf(1000, 700, { right: 537 })
    const sur = surplus(plan)
    check(
      'one axis: the unextended height is a whole number of grid steps at the scale',
      near(700 * plan.scale, plan.render.height) && plan.render.height % ALIGNMENT === 0,
      true,
    )
    check(
      'one axis: no surplus on the unextended sides',
      [plan.renderMargins.top, plan.renderMargins.bottom, plan.renderMargins.left],
      [0, 0, 0],
    )
    check(
      'one axis: the extended side takes the whole surplus, under one grid step',
      sur.right >= 0 &&
        sur.right < ALIGNMENT &&
        near(1537 * plan.scale + sur.right, plan.render.width, 1e-6),
      true,
    )
    check(
      'one axis: the window spans the whole unextended axis, nothing to clear',
      [plan.window.y, plan.window.height, plan.windowClear.top, plan.windowClear.bottom],
      [0, plan.render.height, 0, 0],
    )
  }
  // Only the vertical axis extended: the width lands on the grid.
  {
    const plan = planOf(640, 900, { top: 333 })
    check(
      'one axis (vertical): the unextended width lands on the grid without surplus',
      near(640 * plan.scale, plan.render.width) &&
        plan.render.width % ALIGNMENT === 0 &&
        plan.renderMargins.left === 0 &&
        plan.renderMargins.right === 0 &&
        plan.renderMargins.bottom === 0,
      true,
    )
  }

  // The surplus split between both sides of an axis follows the extensions.
  {
    const plan = planOf(900, 600, { left: 100, right: 300 })
    const sur = surplus(plan)
    check(
      'surplus split 1:3 by extension',
      sur.left > 0 && near(sur.right, 3 * sur.left, 1e-6),
      true,
    )
  }

  // Both axes: each axis's surplus only on its extended sides, split by
  // extension; the render on the grid.
  {
    const plan = planOf(777, 555, { left: 50, right: 150, bottom: 222 })
    const sur = surplus(plan)
    check(
      'both axes: horizontal surplus split 1:3',
      near(sur.right, 3 * sur.left, 1e-6) && sur.left + sur.right < ALIGNMENT,
      true,
    )
    check('both axes: no surplus on the unextended top', plan.renderMargins.top, 0)
    check(
      'both axes: the bottom takes the vertical surplus',
      sur.bottom >= 0 && sur.bottom < ALIGNMENT,
      true,
    )
    check(
      'both axes: render on the grid',
      plan.render.width % ALIGNMENT === 0 && plan.render.height % ALIGNMENT === 0,
      true,
    )
    check(
      'both axes: one uniform scale (frame × scale + surplus = render)',
      [
        near(977 * plan.scale + sur.left + sur.right, plan.render.width, 1e-6),
        near(777 * plan.scale + sur.top + sur.bottom, plan.render.height, 1e-6),
      ],
      [true, true],
    )
  }

  // A sweep: every plan's window covers the frame, the render stays in the
  // contract at about one megapixel, and no unextended side gets surplus.
  {
    const sizes: [number, number][] = [
      [1024, 1024],
      [832, 1216],
      [1216, 832],
      [300, 200],
      [2048, 1536],
      [513, 1999],
      [64, 64],
    ]
    const extensions: Partial<SpriteMargins>[] = [
      { right: 1 },
      { left: 17, right: 29 },
      { bottom: 640 },
      { top: 3, bottom: 1 },
      { left: 200, top: 200, right: 200, bottom: 200 },
      { left: 1, top: 1 },
      { right: 900, bottom: 1300 },
      { left: 5000 },
    ]
    let planned = 0
    let windowsOk = 0
    let contractOk = 0
    let budgetOk = 0
    let unextendedOk = 0
    let minArea = Infinity
    let minAreaUpTo4 = Infinity
    for (const [w, h] of sizes) {
      for (const ext of extensions) {
        const result = planExpand(w, h, ext)
        if (!result.ok) continue
        const plan = result.plan
        planned += 1
        if (windowCoversFrame(plan, w, h)) windowsOk += 1
        if (isValidDims(plan.render.width, plan.render.height)) contractOk += 1
        const area = plan.render.width * plan.render.height
        if (area <= MAX_RENDER_AREA) budgetOk += 1
        minArea = Math.min(minArea, area)
        const { width: tw, height: th } = plan.readout
        if (Math.max(tw / th, th / tw) <= 4) minAreaUpTo4 = Math.min(minAreaUpTo4, area)
        const e = sanitizeExtension(ext)
        const r = plan.renderMargins
        const unextended =
          (e.left > 0 || r.left === 0) &&
          (e.top > 0 || r.top === 0) &&
          (e.right > 0 || r.right === 0) &&
          (e.bottom > 0 || r.bottom === 0)
        if (unextended) unextendedOk += 1
      }
    }
    check('sweep: plans made', planned > 40, true)
    check('sweep: every window covers its frame', windowsOk, planned)
    check('sweep: every render satisfies the size contract', contractOk, planned)
    check('sweep: every render within half a grid step above 1 MP', budgetOk, planned)
    // A narrow frame whose short, unextended axis is locked to the grid
    // moves in coarse steps: 64 × 704 renders at 256 × 2816 (0.69 MP).
    check('sweep: every frame up to 4:1 renders at least 0.8 MP', minAreaUpTo4 >= 0.8 * MP, true)
    check('sweep: every render at least 0.65 MP', minArea >= 0.65 * MP, true)
    check('sweep: no unextended side gains area', unextendedOk, planned)
  }

  // A 1090 × 962 frame at one megapixel sits just past a grid step on
  // both sides; rounding both up (1152 × 1024) would overshoot the budget,
  // so the scale is lowered until the area fits.
  {
    const plan = planOf(1000, 900, { right: 90, bottom: 62 })
    check(
      'a frame just past a grid step on both sides is lowered into the budget',
      plan.render.width * plan.render.height <= MAX_RENDER_AREA &&
        plan.scale < Math.sqrt(MP / (1090 * 962)),
      true,
    )
  }

  // A side cropped, the other extended: the surplus shows more of the
  // picture on the cropped side before any reaches the extended side.
  {
    const plan = planOf(1216, 832, { left: -700, right: 600 })
    const sur = surplus(plan)
    const total = plan.render.width - 1116 * plan.scale
    check('crop: the frame is the cropped size', plan.readout.width, 1116)
    check('crop: the case has a surplus', total > 1, true)
    check(
      'crop: a deep crop takes the whole surplus',
      near(sur.left, total, 1e-6) && near(sur.right, 0, 1e-6),
      true,
    )
    check(
      'crop: detail rises over the uncropped frame',
      plan.scale > planOf(1216, 832, { right: 600 }).scale,
      true,
    )
    check('crop: the window covers the frame', windowCoversFrame(plan, 1216, 832), true)
    check('crop: signed percent', Math.round(plan.readout.changedPercent.left), -58)
  }
  {
    const plan = planOf(1216, 832, { left: -5, right: 580 })
    const sur = surplus(plan)
    const total = plan.render.width - 1791 * plan.scale
    check(
      'crop: a shallow crop takes surplus up to its depth, the extended side the rest',
      total > 5 * plan.scale &&
        near(plan.renderMargins.left, 0, 1e-6) &&
        near(sur.left + sur.right, total, 1e-6),
      true,
    )
  }
  // An axis that is only cropped lands on the grid, without surplus.
  {
    const plan = planOf(1000, 900, { right: 300, top: -200, bottom: -57 })
    check(
      'crop: an axis only cropped gets no surplus',
      near(643 * plan.scale, plan.render.height) &&
        plan.renderMargins.top === -200 &&
        plan.renderMargins.bottom === -57,
      true,
    )
  }
  // A sweep over cropped frames.
  {
    const extensions: Partial<SpriteMargins>[] = [
      { left: -1, right: 1 },
      { left: -40, right: 300 },
      { left: 250, right: -333, top: -17 },
      { left: -400, top: -300, right: 500, bottom: 200 },
      { top: 900, bottom: -600 },
      { left: -100, right: -100, bottom: 64 },
    ]
    let planned = 0
    let ok = 0
    for (const [w, h] of [
      [1024, 1024],
      [832, 1216],
      [1216, 832],
      [2048, 1536],
    ] as const) {
      for (const ext of extensions) {
        const result = planExpand(w, h, ext)
        if (!result.ok) continue
        const { plan } = result
        planned += 1
        const { extension: e, renderMargins: r, render } = plan
        const sides = ['left', 'top', 'right', 'bottom'] as const
        const inside = sides.every((side) => e[side] > 0 || r[side] <= TOLERANCE)
        if (
          windowCoversFrame(plan, w, h) &&
          isValidDims(render.width, render.height) &&
          render.width * render.height <= MAX_RENDER_AREA &&
          inside
        ) {
          ok += 1
        }
      }
    }
    check('crop sweep: plans made', planned, 24)
    check('crop sweep: window, contract, budget, no new area on a cropped side', ok, planned)
  }

  // Refusals.
  check('zero extension refuses', planExpand(512, 512, {}), {
    ok: false,
    reason: 'no-extension',
  })
  check('a frame that only crops refuses', planExpand(512, 512, { left: -40, top: -3 }), {
    ok: false,
    reason: 'no-extension',
  })
  check(
    'a frame keeping under 64 px of the picture refuses',
    planExpand(512, 512, { left: -449, right: 300 }),
    { ok: false, reason: 'no-picture' },
  )
  check(
    'crops from both sides add up',
    planExpand(512, 512, { left: -300, right: -149, top: 300 }),
    { ok: false, reason: 'no-picture' },
  )
  check('keeping 64 px plans', planExpand(512, 512, { left: -448, right: 300 }).ok, true)
  check(
    'a sprite under 64 px is not cropped at all',
    planExpand(40, 512, { left: -1, right: 300 }),
    { ok: false, reason: 'no-picture' },
  )
  check('a 21:1 frame is too narrow', planExpand(100, 100, { right: 2000 }), {
    ok: false,
    reason: 'too-narrow',
  })
  {
    const sixteen = planExpand(64, 64, { right: 15 * 64 })
    check(
      'a 16:1 frame still renders, its shorter side at the floor',
      sixteen.ok && Math.min(sixteen.plan.render.width, sixteen.plan.render.height),
      MIN_RENDER_SIDE,
    )
  }
  check(
    'refusal messages',
    [
      expandRefusalMessage('no-extension'),
      expandRefusalMessage('no-picture'),
      expandRefusalMessage('too-narrow'),
    ],
    [
      'Drag an edge of the frame outward',
      'Keep more of the picture inside the frame',
      'This frame is too narrow to render',
    ],
  )

  // Readout and warnings.
  {
    const plan = planOf(2400, 1600, { left: 600, top: 400 })
    check(
      'readout: frame size in sprite px',
      [plan.readout.width, plan.readout.height],
      [3000, 2000],
    )
    check(
      'readout: changed % per side of the sprite',
      plan.readout.changedPercent,
      margins({
        left: 25,
        top: 25,
      }),
    )
    check('readout: detail is the scale below 1', near(plan.readout.detail, plan.scale), true)
    check('a large sprite warns of low detail', plan.warnings, ['low-detail'])
  }
  {
    const plan = planOf(200, 150, { right: 50 })
    check('readout: detail is capped at 100 %', plan.readout.detail, 1)
    check('a small sprite has no warning', plan.warnings, [])
  }
  {
    const plan = planOf(300, 300, { right: 700 })
    check('a frame beyond 3:1 warns of cramping', plan.warnings, ['narrow-frame'])
  }
  check('thresholds', [LOW_DETAIL_THRESHOLD, NARROW_FRAME_ASPECT], [0.5, 3])
  check(
    'warning messages',
    [expandWarningMessage('low-detail'), expandWarningMessage('narrow-frame')],
    [
      'The new area will be noticeably softer than the sprite. A smaller frame keeps more detail.',
      'Long, narrow frames cramp the content. Extending the other axis too helps.',
    ],
  )

  // Sanitizing: integers of either sign, missing and non-finite sides 0.
  check(
    'sanitize: rounds and fills, keeping the sign',
    sanitizeExtension({ left: 2.6, top: -5, right: Number.NaN }),
    { left: 3, top: -5, right: 0, bottom: 0 },
  )

  return results
}

export async function runExpandFrameSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const session = useSessionState()
  const store = useExpandFrame()
  const selectionBefore = [...session.selectedSpriteIds.value]
  const a = 'expand-frame-a' as SpriteId
  const b = 'expand-frame-b' as SpriteId
  try {
    session.replaceSelection([a])
    await nextTick()
    check('no frame at first', store.extensionFor(a), margins({}))

    store.setExtension(a, { left: 12.4, bottom: -3, right: 40 })
    check(
      'the setter rounds to integers, keeping the sign',
      store.extensionFor(a),
      margins({ left: 12, right: 40, bottom: -3 }),
    )
    store.setExtension(a, { top: 7 })
    check(
      'sides left out keep their value',
      store.extensionFor(a),
      margins({
        left: 12,
        top: 7,
        right: 40,
        bottom: -3,
      }),
    )
    check('the frame names its sprite', store.frame.value?.spriteId, a)
    check('another sprite has a zero frame', store.extensionFor(b), margins({}))

    store.setExtension(b, { left: 5 })
    check('a sprite that is not selected cannot take the frame', store.frame.value?.spriteId, a)

    // Selecting the same sprite again keeps the frame.
    session.replaceSelection([a])
    await nextTick()
    check('reselecting the same sprite keeps the frame', store.extensionFor(a).left, 12)

    // Selecting another sprite resets it.
    session.replaceSelection([b])
    await nextTick()
    check('selecting another sprite resets the frame', store.frame.value, null)
    session.replaceSelection([a])
    await nextTick()
    check('the first sprite comes back with a zero frame', store.extensionFor(a), margins({}))

    store.setExtension(a, { right: 10 })
    session.replaceSelection([a, b])
    await nextTick()
    check('a multi-selection resets the frame', store.frame.value, null)

    session.replaceSelection([a])
    await nextTick()
    store.setExtension(a, { right: 10 })
    store.reset()
    check('reset sets the frame back to zero', store.extensionFor(a), margins({}))

    store.setExtension(a, { right: 10 })
    store.setExtension(a, { right: 0 })
    check('a frame set to zero on every side is cleared', store.frame.value, null)
  } finally {
    store.reset()
    session.replaceSelection(selectionBefore)
  }

  return results
}
