// src/selfchecks/flatten.spec.ts
//
// Dev-only self-check for the `f` flatten-selected hotkey.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real stores (document, command stack, session state)
// and the real hotkey binding, driving availability and run through
// `findBinding('flatten-selected')`. It snapshot-and-restores everything it
// touches (sprite list, group records, selection, undo/redo stacks) and
// clears the live sprite list and groups for the duration so only fixture
// sprites can bake into the extracts under test — no wipe.
// Asserts: availability gating (the payload-named spriteId must exist, be
// visible and non-pending — validated directly against live state, no
// singleton-selection requirement; pending and hidden targets stay gated),
// the isolated flatten's byte-exact native-resolution bake with opacity/mask
// reset and untouched identity fields, the 0.5-opacity bake (content alpha
// = composite alpha × 0.5, rendered appearance invariant), neighbor bake-in
// for a visible higher-z neighbor, hidden-neighbor exclusion, the
// flattenSprite undo/redo round-trip (byte-exact rasters, opacity restored),
// grouped-flatten behavior (opacity and effects baked once and reset,
// membership kept, undo restoring effects), the hidden-group gate, and the
// `c` bake-clip-into-empty hotkey (empty-sprite gating, clip canvas space
// composited into the empty sprite, grouped empty target keeps its group,
// undo/redo round-trip).

import { cloneRasterSurface } from '@/canvas/raster'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import { flattenDocument } from '@/canvas/render'
import { neutralEffects } from '@/canvas/effects'
import type {
  CanvasSprite,
  CanvasSpriteGroup,
  JobId,
  SpriteId,
  RasterSurface,
} from '@/types/canvas'
import type { HotkeyBinding, HotkeyContext, HotkeyId } from '@/types/hotkey'
import { hotkeyBindings } from '@/hotkeys/registry'
import { isAvailable } from '@/application/actions'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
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

function findBinding(id: HotkeyId): HotkeyBinding {
  const binding = hotkeyBindings.find((b) => b.id === id)
  if (!binding) throw new Error(`hotkey binding not found in registry: ${id}`)
  return binding
}

let testCounter = 0

function makeTestSprite(label: string, width: number, height: number, fill: string): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = fill
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  testCounter++
  return {
    id: `fl-spec-${label}-${testCounter}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

/** Mirror of the store's recomposite for hand-painted fixture rasters. */
function resyncComposite(sprite: CanvasSprite): void {
  const { content, mask, composite } = sprite
  composite.ctx.clearRect(0, 0, composite.width, composite.height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  composite.ctx.globalCompositeOperation = 'destination-in'
  composite.ctx.drawImage(mask.canvas, 0, 0)
  composite.ctx.globalCompositeOperation = 'source-over'
}

function pixelAt(surface: RasterSurface, x: number, y: number): number[] {
  return [...surface.ctx.getImageData(x, y, 1, 1).data]
}

/** Dimension + full-pixel-buffer equality, byte for byte. */
function pixelsEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `${label}: dimensions differ (${a.width}x${a.height} vs ${b.width}x${b.height})`,
    )
  }
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

/**
 * The flatten bakes the sprite's render-time opacity into the extract: the
 * output's straight-alpha bytes must keep the input's rgb (±1, compositing
 * rounds) while every alpha byte lands within ±1 of input × factor — which,
 * with the mask reset opaque and opacity reset to 1, is exactly the
 * rendered-appearance invariance of the press.
 */
function expectOpacityBaked(
  after: RasterSurface,
  before: RasterSurface,
  factor: number,
  label: string,
): void {
  if (after.width !== before.width || after.height !== before.height) {
    throw new Error(
      `${label}: dimensions differ (${after.width}x${after.height} vs ${before.width}x${before.height})`,
    )
  }
  const da = after.ctx.getImageData(0, 0, after.width, after.height).data
  const db = before.ctx.getImageData(0, 0, before.width, before.height).data
  for (let i = 0; i < da.length; i += 4) {
    const expectedAlpha = db[i + 3]! * factor
    if (Math.abs(da[i + 3]! - expectedAlpha) > 1) {
      throw new Error(
        `${label}: alpha byte ${i + 3} actual ${da[i + 3]}, expected ~${expectedAlpha}`,
      )
    }
    for (let c = 0; c < 3; c++) {
      if (Math.abs(da[i + c]! - db[i + c]!) > 1) {
        throw new Error(
          `${label}: rgb byte ${i + c} differs (actual ${da[i + c]}, expected ~${db[i + c]})`,
        )
      }
    }
  }
}

function expectMaskOpaque(surface: RasterSurface, label: string): void {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      throw new Error(`${label}: mask alpha byte ${i} is ${data[i]}, expected 255`)
    }
  }
}

/** Context a HotkeyBinding.run receives — same shape the dispatcher builds. */
function runContext(key: string): HotkeyContext {
  return { event: new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }) }
}

function sortedIds(ids: Iterable<SpriteId>): string[] {
  return [...ids].map(String).sort()
}

export async function runFlattenSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  /** Clear only the live scene (sprites + groups) for the next case. */
  function resetScene(): void {
    doc.sprites.value.length = 0
    doc.groups.value.length = 0
  }

  /** Detached copies of the live group records, for capture/compare. */
  function detachGroups(): CanvasSpriteGroup[] {
    return doc.groups.value.map((group) => ({
      ...group,
      spriteIds: [...group.spriteIds],
    }))
  }

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const groups = doc.groups.value
    groups.length = 0
    groups.push(
      ...groupsSnapshot.map((group) => ({
        ...group,
        spriteIds: [...group.spriteIds],
      })),
    )
    session.replaceSelection(selectionSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
  }

  const orderIds = (): string[] => doc.sprites.value.map((o) => String(o.id))
  const undoableCount = (): number => stack.stack.value.undoable.length
  const redoableCount = (): number => stack.stack.value.redoable.length
  const lastUndoableKind = (): string | undefined =>
    stack.stack.value.undoable[stack.stack.value.undoable.length - 1]?.kind

  try {
    // Isolate: only fixture sprites in the list for the duration, so no
    // pre-existing sprite can bake into the extracts under test. Each
    // pixel-level block clears again so earlier fixtures can't interfere.
    resetScene()

    // -- availability gates --------------------------------------------------

    await assert(
      'gates: payload-named target validated (missing/pending/hidden unavailable); visible idle target available',
      () => {
        const flatten = findBinding('flatten-selected')
        session.replaceSelection([])
        expectEq(flatten.available(), false, '0 selected resolves no target')
        const a = makeTestSprite('gate-a', 64, 64, '#ff0000')
        const b = makeTestSprite('gate-b', 64, 64, '#00ff00')
        doc.addSprite(a)
        doc.addSprite(b)
        session.replaceSelection([a.id])
        expectEq(flatten.available(), true, 'single idle+visible selected')
        // The payload names the first selection member directly — a valid
        // idle+visible target is flattenable regardless of selection shape.
        session.replaceSelection([a.id, b.id])
        expectEq(flatten.available(), true, '2 selected: named target stays flattenable')
        const p = makeTestSprite('gate-p', 64, 64, '#888888')
        p.status = { kind: 'pending', jobId: 'fl-spec-job' as JobId }
        doc.addSprite(p)
        session.replaceSelection([p.id])
        expectEq(flatten.available(), false, 'pending selected')
        const h = makeTestSprite('gate-h', 64, 64, '#888888')
        h.visible = false
        doc.addSprite(h)
        session.replaceSelection([h.id])
        expectEq(flatten.available(), false, 'hidden selected')
        session.replaceSelection([])
        expectEq(
          isAvailable({ type: 'sprite-flatten', spriteId: 'fl-spec-missing' as SpriteId }),
          false,
          'unknown target rejects',
        )
      },
    )

    // -- isolated flatten, byte-exact -----------------------------------------

    await assert(
      'isolated flatten: byte-exact native-resolution bake, identity fields untouched',
      () => {
        const flatten = findBinding('flatten-selected')
        resetScene()
        const src = makeTestSprite('iso', 64, 32, '#ff0000')
        src.content.ctx.fillStyle = 'rgba(0, 0, 255, 0.5)'
        src.content.ctx.fillRect(0, 0, 32, 32)
        resyncComposite(src)
        doc.addSprite(src)
        session.replaceSelection([src.id])

        const compositeBefore = cloneRasterSurface(src.composite)
        const transformBefore = { ...src.transform }
        const orderBefore = orderIds()
        const countBefore = doc.sprites.value.length

        flatten.run(runContext('f'))

        expectEq(src.content.width, 64, 'content keeps native width (no resample)')
        expectEq(src.content.height, 32, 'content keeps native height (no resample)')
        pixelsEqual(src.content, compositeBefore, 'content equals pre-push composite byte-exactly')
        expectEq(src.opacity, 1, 'opacity reset to 1')
        expectMaskOpaque(src.mask, 'mask reset fully opaque')
        expectEq(src.transform, transformBefore, 'transform untouched')
        expectEq(src.name, null, 'name untouched')
        expectEq(src.provenance, null, 'provenance untouched')
        expectEq(src.visible, true, 'visible untouched')
        expectEq(orderIds(), orderBefore, 'z-order unchanged')
        expectEq(doc.sprites.value.length, countBefore, 'sprite count unchanged')
        expectEq(
          sortedIds(session.selectedSpriteIds.value),
          [String(src.id)],
          'selection unchanged',
        )
        expectEq(lastUndoableKind(), 'flattenSprite', 'flattenSprite pushed')
      },
    )

    // -- opacity bake + reset ---------------------------------------------------

    await assert(
      'opacity 0.5 bakes into content (appearance invariant), opacity resets to 1',
      () => {
        const flatten = findBinding('flatten-selected')
        resetScene()
        const src = makeTestSprite('opac', 64, 32, '#ff0000')
        src.content.ctx.clearRect(32, 0, 32, 32)
        src.content.ctx.fillStyle = 'rgba(0, 0, 255, 0.4)'
        src.content.ctx.fillRect(32, 0, 32, 32)
        resyncComposite(src)
        doc.addSprite(src)
        doc.setOpacity(src.id, 0.5)
        session.replaceSelection([src.id])

        const compositeBefore = cloneRasterSurface(src.composite)
        flatten.run(runContext('f'))

        expectEq(src.opacity, 1, 'opacity reset to 1')
        expectOpacityBaked(
          src.content,
          compositeBefore,
          0.5,
          'baked render opacity (appearance invariant)',
        )
        expectMaskOpaque(src.mask, 'mask opaque so rendered alpha = content alpha')
      },
    )

    // -- neighbor bake-in / hidden exclusion --------------------------------------

    await assert('visible higher-z neighbor bakes into the overlap region', () => {
      const flatten = findBinding('flatten-selected')
      resetScene()
      const src = makeTestSprite('nb-src', 64, 32, '#ff0000')
      const neighbor = makeTestSprite('nb-top', 64, 32, '#00ff00')
      neighbor.transform = { ...identityTransform(), x: 32 }
      doc.addSprite(src)
      doc.addSprite(neighbor)
      session.replaceSelection([src.id])
      flatten.run(runContext('f'))
      expectEq(pixelAt(src.content, 48, 8), [0, 255, 0, 255], 'overlap pixel shows neighbor green')
      expectEq(pixelAt(src.content, 16, 8), [255, 0, 0, 255], 'non-overlap pixel keeps source red')
    })

    await assert('hidden neighbor is excluded from the bake', () => {
      const flatten = findBinding('flatten-selected')
      resetScene()
      const src = makeTestSprite('hn-src', 64, 32, '#ff0000')
      const neighbor = makeTestSprite('hn-top', 64, 32, '#00ff00')
      neighbor.transform = { ...identityTransform(), x: 32 }
      neighbor.visible = false
      doc.addSprite(src)
      doc.addSprite(neighbor)
      session.replaceSelection([src.id])
      flatten.run(runContext('f'))
      expectEq(pixelAt(src.content, 48, 8), [255, 0, 0, 255], 'overlap pixel keeps source red')
    })

    // -- bake-clip-into-empty (c) ----------------------------------------------

    await assert(
      'c baking: gated to a single empty sprite; composites the clip canvas space into it',
      () => {
        const bake = findBinding('bake-clip-into-empty')
        resetScene()
        const empty = makeTestSprite('bake', 64, 32, '#ff0000')
        empty.content.ctx.clearRect(0, 0, 64, 32)
        resyncComposite(empty)
        doc.addSprite(empty)
        session.replaceSelection([empty.id])
        expectEq(bake.available(), true, 'single empty sprite selected')

        // A painted composite is not empty, so it is not eligible; a
        // multi-selection or hidden/pending empty sprite is gated out too.
        empty.content.ctx.fillStyle = '#ff0000'
        empty.content.ctx.fillRect(0, 0, 8, 8)
        resyncComposite(empty)
        expectEq(bake.available(), false, 'painted sprite is not empty')
        const other = makeTestSprite('bake-other', 64, 32, '#00ff00')
        doc.addSprite(other)
        session.replaceSelection([empty.id, other.id])
        expectEq(bake.available(), false, 'two selected')
        doc.removeSprite(other.id)
        session.replaceSelection([empty.id])
        empty.content.ctx.clearRect(0, 0, 64, 32)
        resyncComposite(empty)
        empty.visible = false
        expectEq(bake.available(), false, 'hidden empty sprite')
        empty.visible = true
        empty.status = { kind: 'pending', jobId: 'fl-spec-job' as JobId }
        expectEq(bake.available(), false, 'pending empty sprite')
        empty.status = { kind: 'idle' }

        // Bake: a painted neighbor above composites into the empty sprite
        // — the clip canvas space becomes its content.
        const neighbor = makeTestSprite('bake-top', 64, 32, '#0000ff')
        neighbor.transform = { ...identityTransform(), x: 32 }
        doc.addSprite(neighbor)

        const contentBefore = cloneRasterSurface(empty.content)
        const maskBefore = cloneRasterSurface(empty.mask)
        const opacityBefore = empty.opacity

        bake.run(runContext('c'))

        expectEq(lastUndoableKind(), 'flattenSprite', 'flattenSprite pushed')
        expectEq(
          pixelAt(empty.content, 48, 8),
          [0, 0, 255, 255],
          'overlap pixel shows neighbor blue',
        )
        expectEq(pixelAt(empty.content, 8, 8), [0, 0, 0, 0], 'non-overlap pixel stays transparent')
        expectMaskOpaque(empty.mask, 'mask reset fully opaque')
        expectEq(empty.opacity, 1, 'opacity reset to 1')

        stack.undo()
        expectEq(empty.opacity, opacityBefore, 'undo restores opacity')
        pixelsEqual(empty.content, contentBefore, 'undo restores transparent content byte-exactly')
        pixelsEqual(empty.mask, maskBefore, 'undo restores mask byte-exactly')

        stack.redo()
        expectEq(empty.opacity, 1, 'redo reproduces exec state')
        expectEq(pixelAt(empty.content, 48, 8), [0, 0, 255, 255], 'redo reproduces the bake')
      },
    )

    // -- undo/redo round-trip -------------------------------------------------------

    await assert('flattenSprite undo/redo round-trip: byte-exact rasters, opacity restored', () => {
      const flatten = findBinding('flatten-selected')
      resetScene()
      const src = makeTestSprite('rt', 64, 32, '#ff0000')
      src.content.ctx.fillStyle = 'rgba(0, 0, 255, 0.5)'
      src.content.ctx.fillRect(0, 0, 32, 32)
      src.mask.ctx.globalCompositeOperation = 'destination-out'
      src.mask.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
      src.mask.ctx.fillRect(0, 0, 32, 32)
      src.mask.ctx.globalCompositeOperation = 'source-over'
      resyncComposite(src)
      doc.addSprite(src)
      doc.setOpacity(src.id, 0.3)
      session.replaceSelection([src.id])

      const contentBefore = cloneRasterSurface(src.content)
      const maskBefore = cloneRasterSurface(src.mask)
      const opacityBefore = src.opacity
      const undoableBefore = undoableCount()

      flatten.run(runContext('f'))

      expectEq(undoableCount(), undoableBefore + 1, 'exactly one command pushed')
      expectEq(lastUndoableKind(), 'flattenSprite', 'flattenSprite on the undoable stack')
      expectEq(redoableCount(), 0, 'redoable empty after push')
      expectEq(src.opacity, 1, 'exec state: opacity 1')
      const contentAfterPush = cloneRasterSurface(src.content)
      const maskAfterPush = cloneRasterSurface(src.mask)

      stack.undo()
      expectEq(src.opacity, opacityBefore, 'undo restores opacity')
      pixelsEqual(src.content, contentBefore, 'undo restores content byte-exactly')
      pixelsEqual(src.mask, maskBefore, 'undo restores mask byte-exactly')

      stack.redo()
      expectEq(src.opacity, 1, 'redo reproduces exec state (opacity 1)')
      pixelsEqual(src.content, contentAfterPush, 'redo reproduces content byte-exactly')
      pixelsEqual(src.mask, maskAfterPush, 'redo reproduces mask byte-exactly')
      expectEq(undoableCount(), undoableBefore + 1, 'command back on the undoable stack')
      expectEq(redoableCount(), 0, 'redoable empty again')
    })

    // -- effects and grouped flatten ------------------------------------------------

    await assert(
      'grouped flatten: effects and opacity baked once, membership kept, undo/redo restores',
      () => {
        const flatten = findBinding('flatten-selected')
        resetScene()
        const target = makeTestSprite('gr-target', 64, 32, '#ff0000')
        const farA = makeTestSprite('gr-far-a', 32, 32, '#00ff00')
        farA.transform = { ...identityTransform(), x: 400 }
        doc.addSprite(target)
        doc.addSprite(farA)
        const groupId = doc.createGroups([target.id, farA.id])
        doc.setOpacity(target.id, 0.5)
        doc.setEffect(target.id, 'saturation', 0)
        doc.setEffect(target.id, 'exposure', 0.5)
        session.replaceSelection([target.id])

        const orderBefore = orderIds()
        const groupsBefore = detachGroups()
        const sceneBefore = pixelAt(flattenDocument(doc.document.value), 16, 16)
        expectEq(sceneBefore[3], 128, 'pre-flatten scene alpha ~128 (own opacity 0.5)')
        expectEq(
          sceneBefore[0] === sceneBefore[1] && sceneBefore[1] === sceneBefore[2],
          true,
          'saturation 0 renders grey',
        )

        flatten.run(runContext('f'))

        expectEq(pixelAt(target.content, 16, 16), sceneBefore, 'effects and opacity baked in')
        expectEq(target.opacity, 1, 'own opacity reset to 1')
        expectEq(target.effects, neutralEffects(), 'effects reset to neutral')
        expectMaskOpaque(target.mask, 'mask reset fully opaque')
        expectEq(orderIds(), orderBefore, 'z-order unchanged')
        expectEq(doc.groups.value, groupsBefore, 'group membership kept')
        expectEq(
          String(doc.findGroupOf(target.id)?.id ?? ''),
          String(groupId),
          'target still in its group',
        )
        expectEq(
          pixelAt(flattenDocument(doc.document.value), 16, 16),
          sceneBefore,
          'rendered appearance invariant (effects never applied twice)',
        )

        stack.undo()
        expectEq(pixelAt(target.content, 16, 16), [255, 0, 0, 255], 'undo restores content bytes')
        expectEq(target.opacity, 0.5, 'undo restores own opacity')
        expectEq(
          target.effects,
          { ...neutralEffects(), saturation: 0, exposure: 0.5 },
          'undo restores effects',
        )
        expectEq(
          pixelAt(flattenDocument(doc.document.value), 16, 16),
          sceneBefore,
          'undone scene unchanged',
        )

        stack.redo()
        expectEq(pixelAt(target.content, 16, 16), sceneBefore, 'redo re-bakes')
        expectEq(target.effects, neutralEffects(), 'redo resets effects again')
      },
    )

    await assert('flatten is unavailable for a member of a hidden group', () => {
      const flatten = findBinding('flatten-selected')
      resetScene()
      const member = makeTestSprite('hg-member', 32, 32, '#ff0000')
      doc.addSprite(member)
      const groupId = doc.createGroups([member.id])
      session.replaceSelection([member.id])
      expectEq(flatten.available(), true, 'visible group: available')
      doc.setGroupVisible(groupId, false)
      expectEq(flatten.available(), false, 'hidden group: gated')
      expectEq(member.visible, true, 'own flag untouched')
      doc.setGroupVisible(groupId, true)
      expectEq(flatten.available(), true, 'shown again: available')
    })

    // -- grouped empty target (c) ---------------------------------------------------

    await assert('c baking: grouped empty target bakes the neighbor and keeps its group', () => {
      const bake = findBinding('bake-clip-into-empty')
      resetScene()
      const empty = makeTestSprite('cg-empty', 64, 32, '#ff0000')
      empty.content.ctx.clearRect(0, 0, 64, 32)
      resyncComposite(empty)
      const neighbor = makeTestSprite('cg-top', 64, 32, '#0000ff')
      neighbor.transform = { ...identityTransform(), x: 32 }
      doc.addSprite(empty)
      doc.addSprite(neighbor)
      // Only the empty target is grouped; the overlapping neighbor stays
      // loose so its full-alpha pixels bake in unmodified.
      doc.createGroups([empty.id])
      session.replaceSelection([empty.id])
      expectEq(bake.available(), true, 'grouped empty sprite selected')

      const contentBefore = cloneRasterSurface(empty.content)
      const maskBefore = cloneRasterSurface(empty.mask)
      const groupsBefore = detachGroups()

      bake.run(runContext('c'))

      expectEq(pixelAt(empty.content, 48, 8), [0, 0, 255, 255], 'neighbor pixels baked in')
      expectEq(empty.opacity, 1, 'own opacity reset to 1')
      expectEq(doc.groups.value, groupsBefore, 'target keeps its group')

      stack.undo()
      pixelsEqual(empty.content, contentBefore, 'undo restores transparent content byte-exactly')
      pixelsEqual(empty.mask, maskBefore, 'undo restores mask byte-exactly')
      expectEq(doc.groups.value, groupsBefore, 'undo keeps group records')

      stack.redo()
      expectEq(pixelAt(empty.content, 48, 8), [0, 0, 255, 255], 'redo reproduces the bake')
    })
  } finally {
    restore()
  }

  logResults('flatten', results)
  return results
}
