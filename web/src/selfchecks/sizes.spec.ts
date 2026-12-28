// src/selfchecks/sizes.spec.ts
//
// Self-check fixtures for the size-contract TS mirror.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// The accept/reject sets mirror the backend's pytest fixtures
// (tests/test_size_contract.py): both sides must accept FIXTURE_DIMS and
// reject the same rejection cases — that is the lockstep pin.

import {
  ALIGNMENT,
  FIXTURE_DIMS,
  MAX_AREA_MP,
  MIN_AREA_MP,
  computeDims,
  fitSpriteDims,
  newSpriteDims,
  isValidDims,
  validateDims,
  InvalidDimensionsError,
} from '@/backend/sizes'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const MP = 1024 * 1024

function fixtures(): CheckResult[] {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }

  // Shared fixture list: every backend FIXTURE_DIMS entry is accepted and
  // aligned (the backend test asserts the same).
  for (const [w, h] of FIXTURE_DIMS) {
    check(`fixture ${w}×${h} accepted`, isValidDims(w, h), String(isValidDims(w, h)), 'true')
    check(
      `fixture ${w}×${h} is /${ALIGNMENT}-aligned`,
      w % ALIGNMENT === 0 && h % ALIGNMENT === 0,
      String(w % ALIGNMENT === 0 && h % ALIGNMENT === 0),
      'true',
    )
  }

  // Boundary areas accepted (backend test_boundary_areas_accepted).
  check('512×512 (0.25 MP) accepted', isValidDims(512, 512), 'true', 'true')
  check('576×384 (0.211 MP) accepted', isValidDims(576, 384), 'true', 'true')
  check('3200×1472 (4.49 MP) accepted', isValidDims(3200, 1472), 'true', 'true')

  // Any ratio allowed inside the window (backend test_any_ratio_allowed).
  check('320×1024 (1:3.2) accepted', isValidDims(320, 1024), 'true', 'true')
  check('2752×1088 (wide) accepted', isValidDims(2752, 1088), 'true', 'true')

  // Rejection cases (backend test_rejects_*).
  function rejects(name: string, w: number, h: number, match: string): void {
    let thrown: InvalidDimensionsError | null = null
    try {
      validateDims(w, h)
    } catch (error) {
      thrown = error as InvalidDimensionsError
    }
    check(
      `${w}×${h} rejected (${name})`,
      thrown !== null && thrown.message.includes(match),
      thrown === null ? 'no throw' : thrown.message,
      `contains "${match}"`,
    )
  }
  rejects('non-aligned width', 1000, 1000, 'divisible')
  rejects('non-aligned height', 1024, 1080, 'divisible')
  rejects('below floor', 448, 448, 'below')
  rejects('below floor (mixed)', 384, 512, 'below')
  rejects('above ceiling', 3392, 1600, 'above')
  rejects('above ceiling (2x)', 4096, 2048, 'above')

  // Window edges: exactly MIN/MAX area (in aligned dims) is inside the
  // contract — the validator rejects strictly-below/strictly-above only.
  {
    const atMax = computeDims(1, 1, MAX_AREA_MP)
    check(
      `computeDims at the ${MAX_AREA_MP} MP ceiling stays valid`,
      isValidDims(atMax.width, atMax.height) && (atMax.width * atMax.height) / MP <= MAX_AREA_MP,
      `${atMax.width}×${atMax.height} = ${((atMax.width * atMax.height) / MP).toFixed(3)} MP`,
      `valid and ≤ ${MAX_AREA_MP} MP`,
    )
    const atMin = computeDims(1, 1, MIN_AREA_MP)
    check(
      `computeDims at the ${MIN_AREA_MP} MP floor stays valid`,
      isValidDims(atMin.width, atMin.height) && (atMin.width * atMin.height) / MP >= MIN_AREA_MP,
      `${atMin.width}×${atMin.height} = ${((atMin.width * atMin.height) / MP).toFixed(3)} MP`,
      `valid and ≥ ${MIN_AREA_MP} MP`,
    )
  }

  // computeDims: pinned values for the common aspect pairs.
  {
    const square = computeDims(1, 1)
    check(
      'computeDims(1,1) ≈ 1 MP square',
      square.width === 1024 && square.height === 1024,
      `${square.width}×${square.height}`,
      '1024×1024',
    )
    const portrait = computeDims(2, 3)
    const portraitArea = (portrait.width * portrait.height) / MP
    check(
      'computeDims(2,3) pins to 832×1280',
      portrait.width === 832 && portrait.height === 1280,
      `${portrait.width}×${portrait.height} (${portraitArea.toFixed(3)} MP)`,
      '832×1280',
    )
    const wide = computeDims(16, 9)
    check(
      'computeDims(16,9) pins to 1344×768',
      wide.width === 1344 && wide.height === 768,
      `${wide.width}×${wide.height}`,
      '1344×768',
    )
    const halfMp = computeDims(1, 1, 0.5)
    check(
      'computeDims(1,1,0.5) pins to 704×704',
      halfMp.width === 704 && halfMp.height === 704,
      `${halfMp.width}×${halfMp.height} (${((halfMp.width * halfMp.height) / MP).toFixed(3)} MP)`,
      '704×704',
    )
  }

  // Property sweep: every computed pair satisfies the contract; areas track
  // the target within the rounding slack of /64 (coarse at small targets);
  // extreme ratios (collapsed onto the window edge) keep the requested
  // orientation.
  const aspects: [number, number][] = [
    [1, 1],
    [3, 4],
    [4, 3],
    [2, 3],
    [16, 9],
    [9, 16],
    [10000, 1],
    [1, 10000],
    [37, 53],
  ]
  let allValid = true
  let areaSane = true
  let orientationSane = true
  for (const [aw, ah] of aspects) {
    for (const target of [1, 0.5, MIN_AREA_MP, MAX_AREA_MP]) {
      const dims = computeDims(aw, ah, target)
      if (!isValidDims(dims.width, dims.height)) allValid = false
      const area = (dims.width * dims.height) / MP
      const extreme = aw / ah > 64 || aw / ah < 1 / 64
      if (!extreme) {
        if (Math.abs(area - target) / target > 0.6) areaSane = false
      } else if (aw > ah && dims.width <= dims.height) {
        orientationSane = false
      } else if (ah > aw && dims.height <= dims.width) {
        orientationSane = false
      }
    }
  }
  // No shape, however thin, renders above the ~1 MP sprite size.
  let largest = 0
  for (let step = 0; step <= 400; step++) {
    const ratio = 10 ** (step / 100)
    for (const [w, h] of [
      [ratio, 1],
      [1, ratio],
    ] as const) {
      const dims = computeDims(w, h)
      largest = Math.max(largest, (dims.width * dims.height) / MP)
    }
  }
  check(
    'computeDims stays at or under 1.1 MP for every shape',
    largest <= 1.1,
    `${largest}`,
    '≤ 1.1',
  )

  // fitSpriteDims: large rasters come down to 1 MP with their aspect, the
  // rest keeps its pixels.
  {
    const photo = fitSpriteDims(4032, 3024)
    check(
      'a 12 MP photo fits to about 1 MP at its aspect',
      photo.width === 1182 && photo.height === 887,
      `${photo.width}×${photo.height}`,
      '1182×887',
    )
    for (const [w, h] of [
      [300, 200],
      [1024, 1024],
      [1088, 1024],
    ] as const) {
      const kept = fitSpriteDims(w, h)
      check(
        `${w}×${h} keeps its size`,
        kept.width === w && kept.height === h,
        `${kept.width}×${kept.height}`,
        `${w}×${h}`,
      )
    }
  }

  // newSpriteDims: 1 MP at the exact aspect, whatever the shape.
  for (const [w, h, expected] of [
    [300, 300, '1024×1024'],
    [200, 100, '1448×724'],
    [100, 200, '724×1448'],
    [4000, 1000, '2048×512'],
    [0.02, 0.01, '1448×724'],
  ] as const) {
    const dims = newSpriteDims(w, h)
    const actual = `${dims.width}×${dims.height}`
    check(`a new ${w}×${h} sprite gets ${expected}`, actual === expected, actual, expected)
  }
  {
    let worstArea = 0
    let worstAspect = 0
    let thinOk = true
    for (let step = 0; step <= 400; step++) {
      const ratio = 10 ** (step / 100)
      for (const [w, h] of [
        [ratio * 10, 10],
        [10, ratio * 10],
      ] as const) {
        const dims = newSpriteDims(w, h)
        if (ratio <= 64) {
          worstArea = Math.max(worstArea, Math.abs((dims.width * dims.height) / MP - 1))
          worstAspect = Math.max(worstAspect, Math.abs(dims.width / dims.height / (w / h) - 1))
        } else if (
          Math.max(dims.width, dims.height) !== 8192 ||
          Math.min(dims.width, dims.height) < 1
        ) {
          thinOk = false
        }
      }
    }
    check(
      'new sprites up to 64:1 are within 1 % of 1 MP',
      worstArea < 0.01,
      `${worstArea}`,
      '< 0.01',
    )
    check('new sprites keep their aspect', worstAspect < 0.01, `${worstAspect}`, '< 0.01')
    check('thinner new sprites stop at 8192 px', thinOk, String(thinOk), 'true')
  }

  check('every computeDims output satisfies the contract', allValid, String(allValid), 'true')
  check(
    'computeDims lands near the requested area (rounding slack)',
    areaSane,
    String(areaSane),
    'true',
  )
  check(
    'extreme ratios keep the requested orientation',
    orientationSane,
    String(orientationSane),
    'true',
  )

  return results
}

export function runSizesSelfCheck(): CheckResult[] {
  const results = fixtures()
  logResults('sizes', results)
  return results
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} fixtures pass`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}
