// src/selfchecks/canvas-scene.spec.ts
//
// Scene-rendering self-check: visible/z-ordered inclusion (own and group
// visibility), own opacity as draw alpha, clipping, the fitted flatten's blank fallback
// and 1MP floor, native versus generation-sized extracts, per-axis rect
// scaling, the scope composite's below-frame restriction, and a thin line
// staying whole when its sprite is drawn much smaller. Also pins the
// individual sprite export (`renderSpriteForExport`): own opacity,
// native dimensions, no neighbor bake-in, source left unmutated, and the
// intentional hidden/pending exception to scene-source filtering.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Pixel probes use identity-transform documents with hand-derivable
// colors wherever an exact value is asserted; the shared deterministic
// fixture covers rotation/fractional geometry through aggregate probes.

import { computeDims } from '@/backend/sizes'
import { NO_MARGINS } from '@/canvas/changeMask'
import { spriteWorldRect } from '@/canvas/geometry'
import { visibleContentBounds } from '@/canvas/bounds'
import {
  extractFlattenedClip,
  extractFlattenedClipInRect,
  extractFlattenedClipNative,
  extractFlattenedClipSized,
  flattenDocument,
  flattenDocumentFitted,
  fittedFlattenSize,
  renderScopeComposite,
  renderSelectionMerge,
  renderSpriteForExport,
} from '@/canvas/render'
import {
  type CanvasSprite,
  type Document,
  type DocumentId,
  type GroupId,
  type JobId,
  type RasterSurface,
  type SpriteId,
} from '@/types/canvas'
import { buildFixtureDocument, emptyFixtureDocument } from './fixture'
import type { CheckResult } from './sizes.spec'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): (name: string, fn: () => void) => void {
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

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function solidSprite(
  id: string,
  width: number,
  height: number,
  color: string,
  transform: Partial<CanvasSprite['transform']> = {},
  overrides: Partial<Pick<CanvasSprite, 'opacity' | 'visible' | 'status'>> = {},
): CanvasSprite {
  const content = createSurface(width, height)
  content.ctx.fillStyle = color
  content.ctx.fillRect(0, 0, width, height)
  content.markDirty()
  const mask = createSurface(width, height)
  mask.ctx.fillStyle = 'rgb(255, 255, 255)'
  mask.ctx.fillRect(0, 0, width, height)
  const composite = createSurface(width, height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, ...transform },
    opacity: overrides.opacity ?? 1,
    effects: neutralEffects(),
    text: null,
    visible: overrides.visible ?? true,
    status: overrides.status ?? { kind: 'idle' },
    provenance: null,
  }
}

function makeDoc(
  sprites: CanvasSprite[],
  canvas: { width: number; height: number },
  groups: Document['groups'] = [],
): Document {
  return {
    id: 'scene-spec-doc' as DocumentId,
    name: 'scene selfcheck',
    sprites,
    groups,
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    },
  }
}

function expectPixel(
  surface: RasterSurface,
  x: number,
  y: number,
  expected: [number, number, number, number],
  tolerance: number,
  label: string,
): void {
  const d = surface.ctx.getImageData(x, y, 1, 1).data
  const actual: [number, number, number, number] = [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, d[3] ?? 0]
  for (let channel = 0; channel < 4; channel++) {
    const actualChannel = actual[channel] ?? 0
    const expectedChannel = expected[channel] ?? 0
    if (Math.abs(actualChannel - expectedChannel) > tolerance) {
      throw new Error(
        `${label} @(${x},${y}): actual rgba(${actual.join(',')}), expected rgba(${expected.join(',')}), tolerance ${tolerance}`,
      )
    }
  }
}

function expectFullyTransparent(surface: RasterSurface, label: string): void {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0)
      throw new Error(`${label}: alpha byte ${i + 3} is ${data[i + 3]}, expected 0`)
  }
}

function expectBytesEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${label}: dims differ (${a.width}×${a.height} vs ${b.width}×${b.height})`)
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

const FITTED_PIXELS = 1_000_000

export function runCanvasSceneSelfCheck(): CheckResult[] {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- flattenDocument: inclusion + z-order ------------------------------------

  assert('flattenDocument: canvas dims, z-order inclusion, hidden/pending/frame skipped', () => {
    const red = solidSprite('scene-red', 32, 32, 'rgb(255, 0, 0)')
    const green = solidSprite('scene-green', 32, 32, 'rgb(0, 200, 0)', { x: 16 })
    const orange = solidSprite('scene-orange', 32, 32, 'rgb(255, 160, 0)')
    orange.visible = false
    const blue = solidSprite(
      'scene-blue',
      32,
      32,
      'rgb(0, 80, 255)',
      { x: 40 },
      {
        status: { kind: 'pending', jobId: 'scene-spec-job' as JobId },
      },
    )
    const magenta = solidSprite(
      'scene-frame',
      32,
      32,
      'rgb(255, 0, 255)',
      { x: 32 },
      {
        status: { kind: 'frame' },
      },
    )
    const doc = makeDoc([red, green, orange, blue, magenta], { width: 64, height: 64 })

    const flat = flattenDocument(doc)
    expectEq([flat.width, flat.height], [64, 64], 'flatten dims == canvas settings')
    expectPixel(flat, 8, 16, [255, 0, 0, 255], 1, 'bottom sprite paints (z-order)')
    expectPixel(flat, 24, 16, [0, 200, 0, 255], 1, 'later sprite paints over earlier (z-order)')
    expectPixel(flat, 8, 48, [0, 0, 0, 0], 0, 'area outside every sprite is untouched')
    // orange (hidden) would cover (8,16) if included — red proves exclusion.
    expectPixel(flat, 8, 16, [255, 0, 0, 255], 1, 'hidden sprite excluded')
    // magenta frame is the topmost sprite — green at (40,8) proves exclusion.
    expectPixel(flat, 40, 8, [0, 200, 0, 255], 1, 'frame sprite excluded')
    expectPixel(flat, 48, 8, [0, 0, 0, 0], 0, 'pending sprite excluded')
  })

  // -- effective appearance --------------------------------------------------------

  assert('flatten: own opacity draws as alpha; a hidden group excludes its members', () => {
    const solo = solidSprite('scene-solo', 32, 32, 'rgb(255, 0, 0)', {}, { opacity: 0.5 })
    const member = solidSprite(
      'scene-member',
      32,
      32,
      'rgb(255, 0, 0)',
      { x: 32 },
      { opacity: 0.5 },
    )
    const full = solidSprite('scene-full', 32, 32, 'rgb(255, 0, 0)', { x: 64 })
    const group = {
      id: 'scene-group' as GroupId,
      name: 'G',
      spriteIds: [member.id, full.id],
      visible: true,
      collapsed: false,
    }
    const doc = makeDoc([solo, member, full], { width: 128, height: 32 }, [group])

    const shown = flattenDocument(doc)
    expectPixel(shown, 16, 16, [255, 0, 0, 128], 1, 'ungrouped sprite: own opacity')
    expectPixel(shown, 48, 16, [255, 0, 0, 128], 1, 'group member: own opacity only')
    expectPixel(shown, 80, 16, [255, 0, 0, 255], 1, 'group member at opacity 1 draws opaque')

    group.visible = false
    const hidden = flattenDocument(doc)
    expectPixel(hidden, 16, 16, [255, 0, 0, 128], 1, 'loose sprite unaffected by the group')
    expectPixel(hidden, 48, 16, [0, 0, 0, 0], 0, 'hidden group: member excluded')
    expectPixel(hidden, 80, 16, [0, 0, 0, 0], 0, 'hidden group: second member excluded')
    expectEq([member.visible, full.visible], [true, true], 'member flags untouched')
  })

  // -- individual sprite export (renderSpriteForExport) --------------------------

  assert('sprite export: own opacity, native dims, no neighbor bake-in, source unmutated', () => {
    const solo = solidSprite('scene-export-solo', 32, 32, 'rgb(255, 0, 0)', {}, { opacity: 0.5 })
    const full = solidSprite('scene-export-full', 32, 32, 'rgb(255, 0, 0)', { x: 80 })
    // A neighbor spanning both targets and drawn ABOVE them in z-order: a
    // scene render would bake it in; the per-sprite export must not.
    const neighbor = solidSprite('scene-export-neighbor', 96, 32, 'rgb(0, 200, 0)', { y: 12 })
    const group = {
      id: 'scene-export-group' as GroupId,
      name: 'G',
      spriteIds: [full.id],
      visible: false,
      collapsed: false,
    }
    makeDoc([solo, full, neighbor], { width: 128, height: 64 }, [group])

    const compositeBefore = createSurface(solo.composite.width, solo.composite.height)
    compositeBefore.ctx.drawImage(solo.composite.canvas, 0, 0)

    const soloExport = renderSpriteForExport(solo)
    expectEq([soloExport.width, soloExport.height], [32, 32], 'solo export keeps native dims')
    // (16,16) sits inside the neighbor's overlap region: green would prove
    // a neighbor bake-in; the target red with own-opacity alpha pins both.
    expectPixel(soloExport, 16, 16, [255, 0, 0, 128], 1, 'opacity 0.5 exports at alpha ~128')
    expectPixel(
      soloExport,
      16,
      4,
      [255, 0, 0, 128],
      1,
      'outside-overlap pixel keeps the target red',
    )

    const fullExport = renderSpriteForExport(full)
    expectPixel(
      fullExport,
      16,
      16,
      [255, 0, 0, 255],
      1,
      'member of a hidden group still exports its composite',
    )

    expectBytesEqual(
      solo.composite,
      compositeBefore,
      'export leaves the source composite untouched',
    )
  })

  assert('sprite export: hidden and pending sprites still export their composite', () => {
    const hidden = solidSprite(
      'scene-export-hidden',
      32,
      32,
      'rgb(200, 80, 0)',
      {},
      { visible: false },
    )
    const pending = solidSprite(
      'scene-export-pending',
      32,
      32,
      'rgb(0, 80, 200)',
      { x: 40 },
      { status: { kind: 'pending', jobId: 'scene-export-job' as JobId } },
    )
    makeDoc([hidden, pending], { width: 128, height: 32 })

    const hiddenExport = renderSpriteForExport(hidden)
    expectEq([hiddenExport.width, hiddenExport.height], [32, 32], 'hidden export dims')
    expectPixel(hiddenExport, 16, 16, [200, 80, 0, 255], 1, 'hidden sprite still exports')
    const pendingExport = renderSpriteForExport(pending)
    expectPixel(
      pendingExport,
      16,
      16,
      [0, 80, 200, 255],
      1,
      'pending sprite still exports its placeholder',
    )
  })

  // -- fixture document: aggregate scene probes ----------------------------------

  assert('fixture flatten: dims, transient/hidden exclusion probes', () => {
    const { doc } = buildFixtureDocument()
    const flat = flattenDocument(doc)
    expectEq([flat.width, flat.height], [512, 384], 'fixture flatten dims')
    // Only the pending sprite covers (420, 260) — excluded → transparent.
    expectPixel(flat, 420, 260, [0, 0, 0, 0], 0, 'pending sprite excluded (fixture)')
    // Only the hidden ghost covers (285, 235) — excluded → transparent.
    expectPixel(flat, 285, 235, [0, 0, 0, 0], 0, 'hidden sprite excluded (fixture)')
    // Only the hidden group's member covers (320, 320) — excluded although
    // its own flag is on.
    expectPixel(flat, 320, 320, [0, 0, 0, 0], 0, 'hidden group member excluded (fixture)')
  })

  // -- flattenDocumentFitted: blank fallback, always about 1MP -------------

  assert('fitted flatten: empty document falls back to the blank canvas-size frame', () => {
    const emptyDoc = emptyFixtureDocument()
    const fitted = flattenDocumentFitted(emptyDoc)
    expectEq([fitted.width, fitted.height], [512, 384], 'blank fallback dims == canvas settings')
    expectFullyTransparent(fitted, 'blank fallback is fully transparent')
    expectEq(
      [flattenDocument(emptyDoc).width, flattenDocument(emptyDoc).height],
      [512, 384],
      'fixed flatten of empty doc == canvas dims',
    )
  })

  assert('fitted flatten: about 1MP at the same pixels, whatever the world scale', () => {
    // One picture at five world scales: a red and a blue half, 2:1.
    const renders = [1e-4, 0.01, 1, 45, 1000].map((unit) => {
      const at = (x: number) => ({ x: (3 + x) * unit, y: 7 * unit, scaleX: unit, scaleY: unit })
      const red = solidSprite('scene-scale-red', 100, 100, 'rgb(255, 0, 0)', at(0))
      const blue = solidSprite('scene-scale-blue', 100, 100, 'rgb(0, 0, 255)', at(100))
      return flattenDocumentFitted(makeDoc([red, blue], { width: 512, height: 512 }))
    })
    for (const fitted of renders) {
      expectEq([fitted.width, fitted.height], [1414, 707], 'about 1MP at the content aspect')
      expectPixel(fitted, 1, 1, [255, 0, 0, 255], 1, 'top left is the red half')
      expectPixel(fitted, 700, 350, [255, 0, 0, 255], 1, 'left of the seam')
      expectPixel(fitted, 714, 350, [0, 0, 255, 255], 1, 'right of the seam')
      expectPixel(fitted, 1412, 705, [0, 0, 255, 255], 1, 'bottom right is the blue half')
    }
  })

  assert('fitted flatten size: an extremely thin picture stops at the side limit', () => {
    expectEq(
      fittedFlattenSize({ x: 0, y: 0, width: 50_000, height: 1 }),
      { width: 32_767, height: 1 },
      'side limit',
    )
  })

  assert('fitted flatten: off-canvas content included, off-frame bounds respected', () => {
    const { doc } = buildFixtureDocument()
    const bounds = visibleContentBounds(doc)
    if (!bounds) throw new Error('fixture document has visible bounds')
    // Fixture bounds from the rotated/fractional sprites + off-canvas sprite.
    expectEq(
      [bounds.x, bounds.y, bounds.width, bounds.height].map((v) => Number(v.toFixed(3))),
      [-52.47, -40.25, 1316.97, 162.846],
      'fixture visible bounds',
    )
    const fitted = flattenDocumentFitted(doc)
    const scale = Math.sqrt(FITTED_PIXELS / (bounds.width * bounds.height))
    expectEq(
      [fitted.width, fitted.height],
      [Math.round(bounds.width * scale), Math.round(bounds.height * scale)],
      'fitted dims are the scaled bounds',
    )
    // Off-canvas sprite center (1232.5, −16.25) maps into the fitted surface.
    const originX = bounds.x
    const originY = bounds.y
    expectPixel(
      fitted,
      Math.round((1232.5 - originX) * scale),
      Math.round((-16.25 - originY) * scale),
      [160, 60, 200, 255],
      1,
      'off-canvas sprite included, nothing clipped',
    )
  })

  // -- extractFlattenedClipNative ------------------------------------------------

  assert('native extract: exact native dims, byte-exact single-sprite extract', () => {
    const red = solidSprite('scene-native', 32, 32, 'rgb(255, 0, 0)')
    const doc = makeDoc([red], { width: 64, height: 64 })
    const extract = extractFlattenedClipNative(doc, red.id)
    expectEq([extract.width, extract.height], [32, 32], 'native dims == source content dims')
    expectBytesEqual(extract, red.composite, 'extract == composite (identity source)')
  })

  assert('native extract: neighbor bake-in inside the source footprint', () => {
    const red = solidSprite('scene-nb-red', 32, 32, 'rgb(255, 0, 0)')
    const green = solidSprite('scene-nb-green', 32, 32, 'rgb(0, 200, 0)', { x: 16 })
    const doc = makeDoc([red, green], { width: 64, height: 64 })
    const extract = extractFlattenedClipNative(doc, red.id)
    expectPixel(extract, 24, 16, [0, 200, 0, 255], 1, 'higher-z neighbor bakes into the overlap')
    expectPixel(extract, 8, 16, [255, 0, 0, 255], 1, 'non-overlap keeps the source color')
  })

  assert('native extract: rotated/scaled source maps back to its own local raster', () => {
    // 4×4 source: opaque red left half (local x < 2), transparent right half.
    const source = createSurface(4, 4)
    source.ctx.fillStyle = 'rgb(255, 0, 0)'
    source.ctx.fillRect(0, 0, 2, 4)
    source.markDirty()
    const sourceMask = createSurface(4, 4)
    sourceMask.ctx.fillStyle = 'rgb(255, 255, 255)'
    sourceMask.ctx.fillRect(0, 0, 2, 4)
    sourceMask.markDirty()
    const composite = createSurface(4, 4)
    composite.ctx.drawImage(source.canvas, 0, 0)
    const red: CanvasSprite = {
      id: 'scene-rot-native' as SpriteId,
      name: null,
      content: source,
      mask: sourceMask,
      composite,
      // Konva's T·R·S with rotation 90, scaleX 2, scaleY 3 maps a local
      // point to world via the ordinary transform equation
      // worldX = 40 - 3 × localY, worldY = -12 + 2 × localX — derived here
      // independently of `spriteWorldTransform`.
      transform: { x: 40, y: -12, scaleX: 2, scaleY: 3, rotation: 90 },
      opacity: 1,
      effects: neutralEffects(),
      text: null,
      visible: true,
      status: { kind: 'idle' },
      provenance: null,
    }
    // A blue neighbor fully outside the source's world footprint: its edge
    // sits at worldX = 43. Via the equation that is localY = (40 − 43)/3 =
    // −1 — a full local pixel beyond the source's right edge, so no
    // antialiased fringe can legitimately enter the extraction. It is
    // vertically aligned with the source (same worldY range).
    const blueNeighbor = solidSprite('scene-rot-neighbor', 4, 4, 'rgb(0, 80, 255)', {
      x: 43,
      y: -12,
    })
    const doc = makeDoc([red, blueNeighbor], { width: 512, height: 384 })

    const extract = extractFlattenedClipNative(doc, red.id)
    // Small rasterization tolerance for the rotated resampling; interior
    // samples sit well inside each color region so fringes don't reach them.
    expectEq([extract.width, extract.height], [4, 4], 'native dims == source content dims')
    expectPixel(extract, 1, 1, [255, 0, 0, 255], 2, 'red interior survives the inverse mapping')
    expectPixel(extract, 3, 1, [0, 0, 0, 0], 2, 'transparent right half stays transparent')
    // Nothing of the neighbor's blue may appear anywhere: it lies a full
    // local pixel outside the source footprint.
    const data = extract.ctx.getImageData(0, 0, 4, 4).data
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0
      const g = data[i + 1] ?? 0
      const b = data[i + 2] ?? 0
      const a = data[i + 3] ?? 0
      if (b > 2 && b > r + 2 && b > g + 2) {
        throw new Error(`neighbor blue baked in at byte ${i} (rgba(${r},${g},${b},${a}))`)
      }
    }
  })

  // -- extractFlattenedClip (generation-sized) --------------------------------------

  assert('generation extract: dims follow the size contract, source rect fills the surface', () => {
    const red = solidSprite('scene-genned', 32, 32, 'rgb(255, 0, 0)')
    const doc = makeDoc([red], { width: 64, height: 64 })
    const extract = extractFlattenedClip(doc, red.id)
    const dims = computeDims(32, 32)
    expectEq(
      [extract.width, extract.height],
      [dims.width, dims.height],
      'dims == computeDims contract',
    )
    expectEq([extract.width, extract.height], [1024, 1024], '32×32 aspect → 1024×1024')
    expectPixel(extract, 512, 512, [255, 0, 0, 255], 1, 'source rect fills the extract')
    expectPixel(extract, 4, 4, [255, 0, 0, 255], 1, 'corner pixel scaled')
  })

  // -- extractFlattenedClipInRect (per-axis scaling + clipping) ----------------------

  assert('rect extract: per-axis scaling maps the rect onto the surface', () => {
    const red = solidSprite('scene-rect-red', 32, 32, 'rgb(255, 0, 0)')
    const green = solidSprite('scene-rect-green', 32, 32, 'rgb(0, 200, 0)', { x: 16 })
    const doc = makeDoc([red, green], { width: 64, height: 64 })
    const rect = { x: 0, y: 0, width: 48, height: 32 }
    const extract = extractFlattenedClipInRect(doc, rect)
    const dims = computeDims(48, 32)
    expectEq(
      [extract.width, extract.height],
      [dims.width, dims.height],
      'dims == computeDims contract',
    )
    const scaleX = extract.width / rect.width
    const scaleY = extract.height / rect.height
    expectPixel(
      extract,
      Math.round(8 * scaleX),
      Math.round(16 * scaleY),
      [255, 0, 0, 255],
      1,
      'A-only region',
    )
    expectPixel(
      extract,
      Math.round(24 * scaleX),
      Math.round(16 * scaleY),
      [0, 200, 0, 255],
      1,
      'overlap region shows the top sprite',
    )
    expectPixel(
      extract,
      Math.round(40 * scaleX),
      Math.round(16 * scaleY),
      [0, 200, 0, 255],
      1,
      'B-only region inside the rect',
    )
    // World (56, 16) lies outside the rect → clipped away; the surface pixel
    // for world (47.9, 16) still shows green (nothing drawn beyond the rect).
    expectPixel(
      extract,
      extract.width - 4,
      Math.round(16 * scaleY),
      [0, 200, 0, 255],
      1,
      'rect edge content',
    )
  })

  // -- renderScopeComposite ----------------------------------------------------------

  assert('scope composite: ~1MP uniform scale, below-frame-only source', () => {
    const red = solidSprite('scene-scope-red', 100, 80, 'rgb(255, 0, 0)', { x: 40, y: 30 })
    const frame = solidSprite(
      'scene-scope-frame',
      100,
      80,
      'rgb(255, 0, 255)',
      { x: 40, y: 30 },
      {
        status: { kind: 'frame' },
      },
    )
    const green = solidSprite('scene-scope-green', 100, 80, 'rgb(0, 200, 0)', { x: 40, y: 30 })
    const hiddenBlue = solidSprite('scene-scope-blue', 100, 80, 'rgb(0, 80, 255)', {
      x: 40,
      y: 30,
    })
    hiddenBlue.visible = false
    const pending = solidSprite(
      'scene-scope-pending',
      100,
      80,
      'rgb(0, 0, 255)',
      { x: 40, y: 30 },
      {
        status: { kind: 'pending', jobId: 'scene-spec-job' as JobId },
      },
    )

    const frameRect = spriteWorldRect(frame)
    expectEq(frameRect, { x: 40, y: 30, width: 100, height: 80 }, 'frame rect')
    const scale = Math.sqrt(1_000_000 / (frameRect.width * frameRect.height))
    expectEq(
      [Math.ceil(frameRect.width * scale), Math.ceil(frameRect.height * scale)],
      [1119, 895],
      'scope dims ~1MP (ceil)',
    )

    // Above-frame green must be excluded; below-frame red included.
    const withAbove = makeDoc([red, frame, green, pending, hiddenBlue], {
      width: 512,
      height: 384,
    })
    const scope = renderScopeComposite(withAbove, frameRect, frame.id)
    expectEq([scope.width, scope.height], [1119, 895], 'scope dims')
    expectPixel(
      scope,
      559,
      447,
      [255, 0, 0, 255],
      1,
      'below-frame red composited; above green excluded',
    )

    // A doc where green sits above red, both below the frame: green wins.
    const greenBelow = makeDoc([red, green, frame], { width: 512, height: 384 })
    const scope2 = renderScopeComposite(greenBelow, frameRect, frame.id)
    expectPixel(scope2, 559, 447, [0, 200, 0, 255], 1, 'below-frame set follows z-order')
  })

  assert('scope composite: uniform downscale to ~1MP is allowed', () => {
    const red = solidSprite('scene-scope-big', 2000, 2000, 'rgb(255, 0, 0)')
    const frame = solidSprite(
      'scene-scope-bigframe',
      2000,
      2000,
      'rgb(255, 0, 255)',
      {},
      {
        status: { kind: 'frame' },
      },
    )
    const frameRect = spriteWorldRect(frame)
    const scope = renderScopeComposite(
      makeDoc([red, frame], { width: 512, height: 512 }),
      frameRect,
      frame.id,
    )
    const scale = Math.sqrt(1_000_000 / (frameRect.width * frameRect.height))
    expectEq(
      [scope.width, scope.height],
      [Math.ceil(frameRect.width * scale), Math.ceil(frameRect.height * scale)],
      'downscaled dims == ceil(rect × scale)',
    )
    expectEq([scope.width, scope.height], [1000, 1000], '2000² rect → 1000² scope')
    expectPixel(scope, 500, 500, [255, 0, 0, 255], 1, 'content composited through the downscale')
  })

  // -- smoothing of sprites drawn much smaller ----------------------------------------

  assert('a thin line stays whole when its sprite is baked in 8 times smaller', () => {
    const size = 1024
    const small = size / 8
    const at = 448
    const parent = solidSprite('scene-line-parent', size, size, 'rgb(255, 255, 255)')
    const line = solidSprite('scene-line', size, size, 'rgb(255, 255, 255)', {
      x: at,
      y: at,
      scaleX: 1 / 8,
      scaleY: 1 / 8,
    })
    const { ctx } = line.composite
    ctx.lineWidth = 3
    ctx.moveTo(100, 0)
    ctx.lineTo(920, size)
    ctx.stroke()
    const doc = makeDoc([parent, line], { width: size, height: size })
    const world = { x: 0, y: 0, width: size, height: size }

    // The line's darkness summed per output row, and its spread in percent
    // of the mean: near 0 for a whole line, about 80 for a dotted one.
    const unevenness = (surface: RasterSurface): number => {
      const { data } = surface.ctx.getImageData(at, at, small, small)
      const rows: number[] = []
      for (let y = 24; y < small - 24; y++) {
        let dark = 0
        for (let x = 0; x < small; x++) dark += 255 - (data[(y * small + x) * 4] ?? 0)
        rows.push(dark)
      }
      const mean = rows.reduce((a, b) => a + b) / rows.length
      const variance = rows.reduce((a, b) => a + (b - mean) ** 2, 0) / rows.length
      return (100 * Math.sqrt(variance)) / mean
    }

    const renders: Record<string, RasterSurface> = {
      flatten: extractFlattenedClipNative(doc, parent.id),
      merge: renderSelectionMerge(doc, new Set([parent.id, line.id]), world),
      'redraw extract': extractFlattenedClip(doc, parent.id),
      'sized extract': extractFlattenedClipSized(doc, parent.id, NO_MARGINS, world),
      'rect extract': extractFlattenedClipInRect(doc, world),
    }
    for (const [name, surface] of Object.entries(renders)) {
      expectEq([surface.width, surface.height], [size, size], `${name} dims`)
      const value = unevenness(surface)
      // Negated, so a missing line (NaN) fails too.
      if (!(value < 15))
        throw new Error(`${name}: line unevenness ${value.toFixed(1)}, expected < 15`)
    }
  })

  logResults('canvas-scene', results)
  return results
}
