// src/selfchecks/hotkeys.spec.ts
//
// Dev-only self-check for the central hotkey system.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real stores (document, command stack, session state,
// ui prefs) and the real window keydown listener attached by App.vue,
// driving the dispatcher with synthetic KeyboardEvents. It
// snapshot-and-restores everything it touches (sprite list, selection,
// active tool, brush mode/erase/size prefs, pan/zoom, viewport size,
// undo/redo stacks) — no wipe.
// Asserts: delete + duplicate exec/undo/redo round-trips against the real
// stores (exact z-order, ids, selection), duplicate's pending-source skip,
// the ⇧D empty sprite over the selected sprite (exact rect, z-slot, group,
// ~1MP native size, selection, undo/redo, availability gates),
// the `b`/`x`/`v` brush mode keys (mode + tool switch, `v`'s reveal ↔
// hide flip), the `m` mask-view toggle's tool+mode gate (brush + a mask
// mode), its on-by-default entry and its session-flag flip, the `,`/`.` brush-size nudge
// (tool gate + slider
// clamps), the `h` selection-visibility toggle (availability gates + one
// target state for the whole selection), zoom (`0` fit-all and `1`
// fit-selection against the live bounds computation, including the
// selection's availability gates), z-order
// nudges (`,`/`.` with block semantics for multi-selection), registry
// level availability of the ⌘S save binding (not fired — it would trigger
// a real download), the `g` Generate tool binding, the ⌘G/⌘⇧G
// group/ungroup bindings' availability gates,
// dispatcher combo matching (cmd+shift+z
// case-insensitivity, ctrl ≡ meta normalization), and the editable-target
// guard (native text editing kept in every editable target, including
// meta-combos), and the user
// configuration: no same-scope conflicts among the defaults, a rebind that
// dispatches, retires the old key and persists, same-scope-only conflicts
// with session-over-global notes, reassign/unbind/reset, sanitizing of
// stored overrides, the dialog pausing dispatch, the eyedropper following
// its rebound hold key, combo formatting and refused combos. It starts from
// the defaults and restores the stored overrides afterwards.

import { nextTick } from 'vue'
import type { CanvasSprite, JobId, SpriteId } from '@/types/canvas'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform, spriteWorldTransform } from '@/canvas/geometry'
import { isCompositeEmpty, selectedContentBounds, visibleContentBounds } from '@/canvas/bounds'
import type { HotkeyBinding, HotkeyContext, HotkeyId } from '@/types/hotkey'
import { hotkeyBindings } from '@/hotkeys/registry'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { createDeleteSpritesCommand } from '@/composables/useDeleteSpritesCommand'
import { createDuplicateSpritesCommand } from '@/composables/useDuplicateSpritesCommand'
import { commitPreparedCommand } from '@/application/commit'
import { useHotkeyDispatch } from '@/composables/useHotkeyDispatch'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { MAX_ZOOM, useViewport } from '@/composables/useViewport'
import { useEyedropperGesture } from '@/composables/useEyedropperGesture'
import { useHotkeysDialog } from '@/composables/useHotkeysDialog'
import {
  HOTKEY_STORAGE_KEY,
  comboFor,
  conflictsFor,
  isModified,
  overriddenBy,
  refusalReason,
  resetAllHotkeys,
  resetHotkey,
  sanitizeStoredOverrides,
  setCombo,
  unbind,
} from '@/hotkeys/config'
import { formatCombo, hotkeyLabel } from '@/hotkeys/format'
import { neutralEffects } from '@/canvas/effects'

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

function makeTestSprite(label: string): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(64, 64)
  triplet.content.ctx.fillStyle = '#888888'
  triplet.content.ctx.fillRect(0, 0, 64, 64)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  testCounter++
  return {
    id: `hk-spec-${label}-${testCounter}` as SpriteId,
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

interface KeyInit {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  repeat?: boolean
}

function keyup(target: EventTarget, init: KeyInit): void {
  target.dispatchEvent(new KeyboardEvent('keyup', { ...init, bubbles: true, cancelable: true }))
}

/** Put the stored hotkey overrides back exactly as a snapshot of localStorage had them. */
function restoreHotkeyOverrides(raw: string | null): void {
  resetAllHotkeys()
  const stored = sanitizeStoredOverrides(raw === null ? null : JSON.parse(raw))
  for (const [id, combo] of Object.entries(stored.overrides)) {
    if (combo === null) unbind(id as HotkeyId)
    else if (combo) setCombo(id as HotkeyId, combo)
  }
}

function keydown(target: EventTarget, init: KeyInit): boolean {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

/** Context a HotkeyBinding.run receives — same shape the dispatcher builds. */
function runContext(key: string): HotkeyContext {
  return { event: new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }) }
}

function sortedIds(ids: Iterable<SpriteId>): string[] {
  return [...ids].map(String).sort()
}

/** Float-tolerant comparison helpers for the rounding-sensitive asserts. */
function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

export async function runHotkeysSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const toast = useToastStore()

  // The dispatcher is attached by App.vue; calling again is a guarded
  // no-op, so the fixture also works before mount / standalone.
  useHotkeyDispatch()
  useEyedropperGesture()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const toolSnapshot = session.activeTool.value
  const modeSnapshot = prefs.lastBrushMode.value
  const maskViewSnapshot = session.maskViewVisible.value
  const brushSettingsSnapshot = { ...prefs.lastBrushSettings.value }
  const panZoomSnapshot = { ...doc.canvasSettings.value }
  const viewportApi = useViewport()
  const viewportSnapshot = { ...viewportApi.viewport }
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]
  const hotkeyOverridesSnapshot = localStorage.getItem(HOTKEY_STORAGE_KEY)
  const shortcutsDialog = useHotkeysDialog()

  function restore(): void {
    shortcutsDialog.closeShortcuts()
    restoreHotkeyOverrides(hotkeyOverridesSnapshot)
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveGroups = doc.groups.value
    liveGroups.length = 0
    liveGroups.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    session.setActiveTool(toolSnapshot)
    prefs.lastBrushMode.value = modeSnapshot
    session.maskViewVisible.value = maskViewSnapshot
    prefs.lastBrushSettings.value = { ...brushSettingsSnapshot }
    doc.setPanZoom(panZoomSnapshot.panX, panZoomSnapshot.panY, panZoomSnapshot.zoom)
    viewportApi.setSize(viewportSnapshot.width, viewportSnapshot.height)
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

  // Every check below assumes the shipped defaults.
  resetAllHotkeys()

  try {
    // -- deleteSprites -----------------------------------------------------

    await assert('delete exec/undo/redo restores exact z-order (mid-list)', () => {
      const a = makeTestSprite('del-a')
      const b = makeTestSprite('del-b')
      doc.addSprite(a)
      doc.addSprite(b)
      const before = orderIds()
      commitPreparedCommand(createDeleteSpritesCommand([a.id]))
      expectEq(
        orderIds(),
        before.filter((id) => id !== String(a.id)),
        'a removed by exec',
      )
      expectEq(session.selectedSpriteIds.value.has(a.id), false, 'a deselected by exec')
      stack.undo()
      expectEq(orderIds(), before, 'exact z-order restored by undo')
      stack.redo()
      expectEq(
        orderIds(),
        before.filter((id) => id !== String(a.id)),
        'a removed again by redo',
      )
      expectEq(session.selectedSpriteIds.value.has(a.id), false, 'still deselected after redo')
    })

    await assert('multi-delete exec/undo/redo restores both at original indices', () => {
      const c = makeTestSprite('del-c')
      const d = makeTestSprite('del-d')
      doc.addSprite(c)
      doc.addSprite(d)
      session.replaceSelection([c.id, d.id])
      const before = orderIds()
      commitPreparedCommand(createDeleteSpritesCommand([c.id, d.id]))
      expectEq(
        orderIds(),
        before.filter((id) => id !== String(c.id) && id !== String(d.id)),
        'both removed by exec',
      )
      const next = before[before.indexOf(String(c.id)) - 1]
      expectEq(sortedIds(session.selectedSpriteIds.value), [next], 'exec selects the next sprite')
      stack.undo()
      expectEq(orderIds(), before, 'both restored at original indices by undo')
      expectEq(sortedIds(session.selectedSpriteIds.value), [next], 'undo does not touch selection')
      stack.redo()
      expectEq(
        orderIds(),
        before.filter((id) => id !== String(c.id) && id !== String(d.id)),
        'both removed again by redo',
      )
    })

    await assert('a held delete key deletes once', () => {
      const held = makeTestSprite('del-held')
      doc.addSprite(held)
      session.replaceSelection([held.id])
      const before = orderIds()
      expectEq(keydown(window, { key: 'Backspace' }), true, 'the press deletes')
      expectEq(keydown(window, { key: 'Backspace', repeat: true }), true, 'the repeat is swallowed')
      expectEq(orderIds(), before.slice(0, -1), 'only the selected sprite is gone')
      stack.undo()
      doc.removeSprite(held.id)
    })

    // -- duplicateSprites --------------------------------------------------

    await assert('duplicate exec/undo/redo: copies above sources, selection switches', () => {
      const e = makeTestSprite('dup-e')
      const f = makeTestSprite('dup-f')
      doc.addSprite(e)
      doc.addSprite(f)
      const base = orderIds()
      session.replaceSelection([e.id, f.id])
      commitPreparedCommand(createDuplicateSpritesCommand([e.id, f.id]))
      const after = orderIds()
      const eIndex = after.indexOf(String(e.id))
      const fIndex = after.indexOf(String(f.id))
      const eCopyId = after[eIndex + 1]
      const fCopyId = after[fIndex + 1]
      if (!eCopyId || !fCopyId) throw new Error('copy not found directly above its source')
      expectEq(
        after.filter((id) => !base.includes(id)),
        [eCopyId, fCopyId],
        'exactly the two copies are new',
      )
      expectEq(
        after.slice(eIndex, eIndex + 2),
        [String(e.id), eCopyId],
        'copy of e directly above e',
      )
      expectEq(
        after.slice(fIndex, fIndex + 2),
        [String(f.id), fCopyId],
        'copy of f directly above f',
      )
      const eCopy = doc.sprites.value.find((o) => String(o.id) === eCopyId)
      if (!eCopy) throw new Error('copy sprite missing from store')
      expectEq(eCopy.transform, { ...e.transform }, 'copy keeps source transform')
      expectEq(eCopy.status.kind, 'idle', 'copy is idle')
      expectEq(eCopy.content === e.content, false, 'copy raster is a separate surface')
      expectEq(eCopy.content.width, e.content.width, 'copy raster keeps native size')
      expectEq(
        sortedIds(session.selectedSpriteIds.value),
        [eCopyId, fCopyId].sort(),
        'selection switched to the copies',
      )
      stack.undo()
      expectEq(orderIds(), base, 'copies removed by undo')
      expectEq(
        sortedIds(session.selectedSpriteIds.value),
        sortedIds([e.id, f.id]),
        'selection restored to the sources by undo',
      )
      stack.redo()
      expectEq(orderIds(), after, 'copies re-inserted at the same z-order by redo')
      expectEq(
        sortedIds(session.selectedSpriteIds.value),
        [eCopyId, fCopyId].sort(),
        'selection back on the copies after redo',
      )
    })

    await assert('duplicate skips pending sources (availability + run + toast)', () => {
      const duplicate = findBinding('duplicate-selected')
      const p = makeTestSprite('pend-p')
      p.status = { kind: 'pending', jobId: 'hk-spec-job' as JobId }
      doc.addSprite(p)
      session.replaceSelection([p.id])
      expectEq(duplicate.available(), false, 'pending-only selection is not duplicable')
      const beforeCount = undoableCount()
      commitPreparedCommand(createDuplicateSpritesCommand([p.id]))
      expectEq(undoableCount(), beforeCount, 'no command pushed for pending-only selection')
      // Mixed selection through the real binding: only the idle source is
      // copied, the pending one is skipped with a toast.
      const e = doc.sprites.value.find((o) => String(o.id).startsWith('hk-spec-dup-e'))
      if (!e) throw new Error('dup-e fixture sprite missing')
      session.replaceSelection([e.id, p.id])
      expectEq(duplicate.available(), true, 'mixed selection is duplicable')
      const countBefore = undoableCount()
      const orderBefore = orderIds()
      duplicate.run(runContext('d'))
      expectEq(undoableCount(), countBefore + 1, 'command pushed for mixed selection')
      const order = orderIds()
      const eIndex = order.indexOf(String(e.id))
      const copyId = order[eIndex + 1]
      if (!copyId || copyId === String(e.id) || copyId === String(p.id)) {
        throw new Error('expected a fresh copy directly above the idle source')
      }
      expectEq(order.includes(String(p.id)), true, 'pending source untouched')
      expectEq(
        order.filter((id) => !orderBefore.includes(id)),
        [copyId],
        'exactly one copy created',
      )
      expectEq(sortedIds(session.selectedSpriteIds.value), [copyId], 'selection is the new copy')
      expectEq(
        toast.messages.some((t) => t.message === "Pending sprites can't be duplicated"),
        true,
        'skip toast pushed',
      )
    })

    // -- empty-above-selected (shift+d) ------------------------------------

    await assert('shift+d creates an empty sprite exactly over the selected sprite', () => {
      const emptyAbove = findBinding('empty-above-selected')
      expectEq(emptyAbove.defaultCombo, { key: 'd', modifiers: ['shift'] }, 'combo is shift+d')
      const src = makeTestSprite('ea-src')
      src.transform = { x: 120, y: -40, scaleX: -2.5, scaleY: 1.25, rotation: 30 }
      const other = makeTestSprite('ea-other')
      doc.addSprite(src)
      doc.addSprite(other)
      doc.createGroups([src.id, other.id])
      session.setActiveTool('select')
      session.clearSelection()
      expectEq(emptyAbove.available(), false, 'unavailable with an empty selection')
      session.replaceSelection([src.id, other.id])
      expectEq(emptyAbove.available(), false, 'unavailable with 2 selected sprites')
      session.replaceSelection([src.id])
      expectEq(emptyAbove.available(), true, 'available with exactly one selected sprite')

      const base = orderIds()
      expectEq(keydown(window, { key: 'D', shiftKey: true }), true, 'shift+D matches')
      const after = orderIds()
      const srcIndex = after.indexOf(String(src.id))
      const newId = after[srcIndex + 1]
      expectEq(
        after.filter((id) => !base.includes(id)),
        [newId],
        'exactly one sprite created, directly above the source',
      )
      const created = doc.sprites.value.find((o) => String(o.id) === newId)
      if (!created) throw new Error('created sprite missing from store')
      expectEq(isCompositeEmpty(created.composite), true, 'new sprite is fully transparent')
      // Source world size 160×80 (64·2.5 × 64·1.25) → ~1MP for 2:1.
      expectEq(
        [created.content.width, created.content.height],
        [1448, 724],
        'native size is ~1MP for the source world aspect',
      )
      const corners = (sprite: CanvasSprite): number[] => {
        const m = spriteWorldTransform(sprite)
        const { width: w, height: h } = sprite.content
        return [
          [0, 0],
          [w, 0],
          [w, h],
          [0, h],
        ].flatMap(([x, y]) => {
          const p = m.point({ x: x!, y: y! })
          return [Math.round(p.x * 1e6) / 1e6, Math.round(p.y * 1e6) / 1e6]
        })
      }
      expectEq(corners(created), corners(src), 'world corners match the source exactly')
      expectEq(
        doc.findGroupOf(created.id)?.id ?? null,
        doc.findGroupOf(src.id)?.id ?? null,
        'new sprite joins the source group',
      )
      expectEq(sortedIds(session.selectedSpriteIds.value), [newId], 'selection is the new sprite')
      expectEq(session.activeTool.value, 'select', 'active tool unchanged')

      stack.undo()
      expectEq(orderIds(), base, 'undo removes the new sprite')
      expectEq(
        sortedIds(session.selectedSpriteIds.value),
        [String(src.id)],
        'undo restores the selection to the source',
      )
      stack.redo()
      expectEq(orderIds(), after, 'redo re-inserts the same sprite at the same z-slot')
      expectEq(sortedIds(session.selectedSpriteIds.value), [newId], 'redo reselects it')

      src.status = { kind: 'pending', jobId: 'hk-spec-ea-job' as JobId }
      session.replaceSelection([src.id])
      expectEq(emptyAbove.available(), false, 'unavailable for a pending sprite')
      src.status = { kind: 'idle' }
    })

    // -- brush mode keys (b / x / v) -----------------------------------------

    await assert('b / x / v select their paint mode and switch to the brush', async () => {
      const paint = findBinding('brush-paint')
      const erase = findBinding('brush-erase')
      const mask = findBinding('brush-mask')
      // VueUse defers localStorage writes to a pre-flush watcher, while a
      // fresh useUiPrefs() reads storage synchronously — so a pref write
      // must settle (nextTick) before a binding re-reads it, exactly as it
      // long since settled by the time a real keydown arrives.
      for (const [binding, key, expected] of [
        [erase, 'x', 'erase'],
        [paint, 'b', 'paint'],
        [mask, 'v', 'mask-reveal'],
      ] as const) {
        session.setActiveTool('select')
        expectEq(binding.available(), true, `${key} available from the select tool`)
        binding.run(runContext(key))
        await nextTick()
        expectEq(session.activeTool.value, 'brush', `${key} switches to the brush`)
        expectEq(prefs.lastBrushMode.value, expected, `${key} selects ${expected}`)
      }
    })

    await assert(
      'v flips reveal ↔ hide in a mask mode, and enters the mask in reveal',
      async () => {
        const mask = findBinding('brush-mask')
        session.setActiveTool('brush')
        prefs.lastBrushMode.value = 'mask-reveal'
        await nextTick()
        mask.run(runContext('v'))
        await nextTick()
        expectEq(prefs.lastBrushMode.value, 'mask-hide', 'v flips reveal → hide')
        mask.run(runContext('v'))
        await nextTick()
        expectEq(prefs.lastBrushMode.value, 'mask-reveal', 'v flips hide → reveal')
        prefs.lastBrushMode.value = 'erase'
        await nextTick()
        mask.run(runContext('v'))
        await nextTick()
        expectEq(prefs.lastBrushMode.value, 'mask-reveal', 'v from erase enters reveal')
      },
    )

    // -- mask view toggle (m) --------------------------------------------------

    await assert('m toggles the mask view only under brush + a mask mode', async () => {
      const toggle = findBinding('toggle-mask-view')
      session.maskViewVisible.value = false
      session.setActiveTool('select')
      expectEq(toggle.available(), false, 'm unavailable on select tool')
      session.setActiveTool('brush')
      for (const mode of ['paint', 'erase'] as const) {
        prefs.lastBrushMode.value = mode
        await nextTick()
        expectEq(toggle.available(), false, `m unavailable in ${mode} mode`)
      }
      prefs.lastBrushMode.value = 'mask-hide'
      await nextTick()
      expectEq(toggle.available(), true, 'm available in mask-hide mode')
      expectEq(session.maskViewVisible.value, true, 'entering a mask mode shows the mask view')
      toggle.run(runContext('m'))
      await nextTick()
      expectEq(session.maskViewVisible.value, false, 'm turns the mask view off')
      prefs.lastBrushMode.value = 'mask-reveal'
      await nextTick()
      expectEq(toggle.available(), true, 'm available in mask-reveal mode')
      expectEq(session.maskViewVisible.value, false, 'flipping hide → reveal keeps the view off')
      toggle.run(runContext('m'))
      await nextTick()
      expectEq(session.maskViewVisible.value, true, 'm turns the mask view on')
      session.setActiveTool('select')
      await nextTick()
      expectEq(session.maskViewVisible.value, false, 'leaving the brush clears the mask view')
      session.setActiveTool('brush')
      await nextTick()
      expectEq(session.maskViewVisible.value, true, 're-entering the mask shows the view again')
      toggle.run(runContext('m'))
      await nextTick()
      expectEq(keydown(window, { key: 'm' }), true, 'm matches and preventDefaults')
      expectEq(session.maskViewVisible.value, true, 'dispatcher keydown toggles the view')
      expectEq(keydown(window, { key: 'm' }), true, 'm matches again')
      expectEq(session.maskViewVisible.value, false, 'second keydown toggles back off')
    })

    // -- brush size nudge (, / .) -------------------------------------------

    await assert(', and . nudge brush size with clamping, brush tool only', async () => {
      const smaller = findBinding('brush-size-smaller')
      const larger = findBinding('brush-size-larger')
      session.setActiveTool('select')
      expectEq(smaller.available(), false, 'smaller unavailable on select tool')
      expectEq(larger.available(), false, 'larger unavailable on select tool')
      session.setActiveTool('brush')
      expectEq(smaller.available(), true, 'smaller available on brush tool')
      expectEq(larger.available(), true, 'larger available on brush tool')

      prefs.lastBrushSettings.value = { sizeRatio: 0.1, hardness: 0.8, opacity: 1 }
      await nextTick()
      smaller.run(runContext(','))
      await nextTick()
      expectEq(round4(prefs.lastBrushSettings.value.sizeRatio), 0.0909, 'smaller divides by ~1.1')
      larger.run(runContext('.'))
      await nextTick()
      expectEq(round4(prefs.lastBrushSettings.value.sizeRatio), 0.1, 'larger undoes smaller')
      larger.run(runContext('.'))
      await nextTick()
      larger.run(runContext('.'))
      await nextTick()
      expectEq(round4(prefs.lastBrushSettings.value.sizeRatio), 0.121, 'larger multiplies by ~1.1')

      prefs.lastBrushSettings.value = { sizeRatio: 0.021, hardness: 0.8, opacity: 1 }
      await nextTick()
      smaller.run(runContext(','))
      await nextTick()
      expectEq(prefs.lastBrushSettings.value.sizeRatio, 0.02, 'smaller clamps to slider minimum')

      prefs.lastBrushSettings.value = { sizeRatio: 1, hardness: 0.8, opacity: 1 }
      await nextTick()
      larger.run(runContext('.'))
      await nextTick()
      expectEq(prefs.lastBrushSettings.value.sizeRatio, 1, 'larger clamps to slider maximum')
    })

    // -- toggle-selection-visibility (h) --------------------------------------

    await assert('h toggles selection visibility as one target state', () => {
      const toggle = findBinding('toggle-selection-visibility')
      session.clearSelection()
      expectEq(toggle.available(), false, 'h unavailable with empty selection')

      const shown = makeTestSprite('vis-a')
      const hidden = makeTestSprite('vis-b')
      hidden.visible = false
      const pending = makeTestSprite('vis-pend')
      pending.status = { kind: 'pending', jobId: 'hk-spec-job' as JobId }
      doc.addSprite(shown)
      doc.addSprite(hidden)
      doc.addSprite(pending)

      session.replaceSelection([pending.id])
      expectEq(toggle.available(), false, 'h unavailable for pending-only selection')

      // Mixed selection: one target state — any visible member hides all,
      // an all-hidden selection shows all.
      session.replaceSelection([shown.id, hidden.id])
      expectEq(toggle.available(), true, 'h available for a selection with an idle member')
      toggle.run(runContext('h'))
      expectEq(
        doc.sprites.value.find((o) => o.id === shown.id)?.visible,
        false,
        'mixed selection: visible member hidden',
      )
      expectEq(
        doc.sprites.value.find((o) => o.id === hidden.id)?.visible,
        false,
        'mixed selection: hidden member stays hidden',
      )
      toggle.run(runContext('h'))
      expectEq(
        doc.sprites.value.find((o) => o.id === shown.id)?.visible,
        true,
        'second press shows all',
      )
      expectEq(
        doc.sprites.value.find((o) => o.id === hidden.id)?.visible,
        true,
        'second press shows all (hidden member too)',
      )

      // Pending members flip with the rest of the selection (plain flag).
      session.replaceSelection([shown.id, pending.id])
      toggle.run(runContext('h'))
      expectEq(
        doc.sprites.value.find((o) => o.id === pending.id)?.visible,
        false,
        'pending member flips too',
      )
    })

    // -- save-project (cmd+s) -------------------------------------------------

    await assert('cmd+s save binding is registered and always available', () => {
      const save = findBinding('save-project')
      expectEq(save.available(), true, 'save always available')
      expectEq(
        save.defaultCombo,
        { key: 's', modifiers: ['meta'] },
        'combo is meta+s (ctrl normalizes to meta)',
      )
      // Not fired here — running it would trigger a real download.
    })

    // -- generate-tool (g) and the editable-target guard ------------------------

    await assert('g opens the Generate tool; editable targets keep native keys', async () => {
      const generate = findBinding('generate-tool')
      expectEq(generate.available(), true, 'generate tool always available')
      expectEq(generate.defaultCombo, { key: 'g', modifiers: [] }, 'combo is g')

      const prompt = document.createElement('textarea')
      document.body.appendChild(prompt)
      try {
        prompt.focus()
        expectEq(
          keydown(prompt, { key: 'k', metaKey: true }),
          false,
          'cmd+k in the textarea is not an app hotkey',
        )
        expectEq(
          keydown(prompt, { key: 'z', metaKey: true }),
          false,
          'cmd+z in the textarea still keeps native text undo',
        )
        expectEq(keydown(prompt, { key: 'g' }), false, 'plain g in the textarea still types text')
      } finally {
        prompt.remove()
      }
    })

    // -- group-selected / ungroup-selected (cmd+g / cmd+shift+g) ---------------

    await assert('group/ungroup bindings gate on selection size and membership', () => {
      const group = findBinding('group-selected')
      const ungroup = findBinding('ungroup-selected')
      expectEq(group.defaultCombo, { key: 'g', modifiers: ['meta'] }, 'group combo is meta+g')
      expectEq(
        ungroup.defaultCombo,
        { key: 'g', modifiers: ['meta', 'shift'] },
        'ungroup combo is meta+shift+g',
      )

      session.clearSelection()
      expectEq(group.available(), false, 'group unavailable with empty selection')
      expectEq(ungroup.available(), false, 'ungroup unavailable with empty selection')

      const a = makeTestSprite('grp-a')
      const b = makeTestSprite('grp-b')
      doc.addSprite(a)
      doc.addSprite(b)
      session.replaceSelection([a.id])
      expectEq(group.available(), false, 'group needs at least 2 selected sprites')
      session.replaceSelection([a.id, b.id])
      expectEq(group.available(), true, 'group available with 2 selected sprites')

      // Grouped via the store directly — no command is pushed, so later
      // undo/redo count asserts are unaffected.
      doc.createGroups([a.id, b.id])
      expectEq(ungroup.available(), true, 'ungroup available with a grouped member selected')
      session.clearSelection()
      expectEq(ungroup.available(), false, 'ungroup unavailable without selection')
      session.replaceSelection([b.id])
      expectEq(ungroup.available(), true, 'ungroup available with any grouped member selected')
      doc.removeFromGroups([a.id, b.id])
      expectEq(ungroup.available(), false, 'ungroup unavailable once the group is gone')
    })

    // -- zoom (0 / 1) -----------------------------------------------------------

    await assert('0 zooms to fit all content; 1 zooms to fit the selection', () => {
      const fit = findBinding('zoom-to-fit')
      const fitSelection = findBinding('zoom-fit-selection')
      viewportApi.setSize(1000, 800)
      expectEq(fit.available(), true, 'fit always available')

      session.clearSelection()
      expectEq(fitSelection.available(), false, 'fit-selection unavailable with empty selection')

      // Expected fit from the live document state — leftover fixture
      // sprites included; the pending one is skipped by the bounds helper.
      const bounds = visibleContentBounds(doc.document.value)
      if (!bounds) throw new Error('fixture document has no visible content to fit')
      const expectedZoom = Math.min(
        MAX_ZOOM,
        0.9 * Math.min(1000 / bounds.width, 800 / bounds.height),
      )
      fit.run(runContext('0'))
      const after = doc.canvasSettings.value
      expectEq(round6(after.zoom), round6(expectedZoom), 'fit zoom matches bounds computation')
      expectEq(
        round6(after.panX),
        round6(500 - (bounds.x + bounds.width / 2) * expectedZoom),
        'fit centers bounds horizontally',
      )
      expectEq(
        round6(after.panY),
        round6(400 - (bounds.y + bounds.height / 2) * expectedZoom),
        'fit centers bounds vertically',
      )

      // Selection fit gates: hidden-only and pending-only selections are
      // not fittable — the same skip rules the bounds helper applies.
      const target = makeTestSprite('fit-a')
      // Paint only the top-left 16×16 of the 64×64 raster: selection fit
      // must use the visible footprint, not the full raster rect.
      target.composite.ctx.clearRect(16, 0, 48, 64)
      target.composite.ctx.clearRect(0, 16, 16, 48)
      const hidden = makeTestSprite('fit-hidden')
      hidden.visible = false
      const pending = makeTestSprite('fit-pend')
      pending.status = { kind: 'pending', jobId: 'hk-spec-job' as JobId }
      doc.addSprite(target)
      doc.addSprite(hidden)
      doc.addSprite(pending)

      session.replaceSelection([hidden.id])
      expectEq(
        fitSelection.available(),
        false,
        'fit-selection unavailable for hidden-only selection',
      )
      session.replaceSelection([pending.id])
      expectEq(
        fitSelection.available(),
        false,
        'fit-selection unavailable for pending-only selection',
      )
      session.replaceSelection([target.id, hidden.id, pending.id])
      expectEq(fitSelection.available(), true, 'fit-selection available with one fittable member')

      // The bounds cover only the painted footprint (16×16 raster region
      // plus the half-sample edge expansion) — hidden and pending members
      // and the transparent raster margin are all excluded.
      const selectedBounds = selectedContentBounds(
        doc.document.value,
        session.selectedSpriteIds.value,
      )
      if (!selectedBounds) throw new Error('selection has no visible content to fit')
      expectEq(selectedBounds.x, 0, 'footprint bounds start at the painted region')
      expectEq(selectedBounds.y, 0, 'footprint bounds start at the painted region')
      expectEq(selectedBounds.width, 16.5, 'footprint bounds exclude the unpainted raster area')
      expectEq(selectedBounds.height, 16.5, 'footprint bounds exclude the unpainted raster area')
      const selZoom = Math.min(
        MAX_ZOOM,
        0.9 * Math.min(1000 / selectedBounds.width, 800 / selectedBounds.height),
      )
      fitSelection.run(runContext('1'))
      const afterSel = doc.canvasSettings.value
      expectEq(
        round6(afterSel.zoom),
        round6(selZoom),
        'selection fit zoom matches bounds computation',
      )
      expectEq(
        round6(afterSel.panX),
        round6(500 - (selectedBounds.x + selectedBounds.width / 2) * selZoom),
        'selection fit centers bounds horizontally',
      )
      expectEq(
        round6(afterSel.panY),
        round6(400 - (selectedBounds.y + selectedBounds.height / 2) * selZoom),
        'selection fit centers bounds vertically',
      )

      expectEq(keydown(window, { key: '0' }), true, '0 matches and preventDefaults')
      expectEq(keydown(window, { key: '1' }), true, '1 matches and preventDefaults')
    })

    // -- z-order nudge (, / .) ---------------------------------------------------

    await assert(', / . nudge z-order with block semantics', () => {
      const backward = findBinding('send-backward')
      const forward = findBinding('bring-forward')
      // The plain `,`/`.` keys are shared with the brush-size nudges, which
      // sit earlier in the table — pin the select tool so the z-order
      // bindings are the ones the dispatcher reaches.
      session.setActiveTool('select')
      session.clearSelection()
      expectEq(backward.available(), false, 'backward unavailable with empty selection')
      expectEq(forward.available(), false, 'forward unavailable with empty selection')

      const a = makeTestSprite('ord-a')
      const b = makeTestSprite('ord-b')
      const c = makeTestSprite('ord-c')
      doc.addSprite(a)
      doc.addSprite(b)
      doc.addSprite(c)
      const initial = orderIds()
      const rest = initial.filter(
        (id) => id !== String(a.id) && id !== String(b.id) && id !== String(c.id),
      )

      // Single selection at the top of the stack: forward is a no-op,
      // backward swaps c below b, forward brings it back.
      session.replaceSelection([c.id])
      expectEq(forward.available(), true, 'forward available with selection')
      expectEq(keydown(window, { key: '.' }), true, '. matches and preventDefaults')
      expectEq(orderIds(), initial, 'forward at the top of the stack is a no-op')
      expectEq(keydown(window, { key: ',' }), true, ', matches and preventDefaults')
      const singleBackward = [...initial]
      const cId = initial[initial.length - 1]!
      const bId = initial[initial.length - 2]!
      singleBackward[initial.length - 2] = cId
      singleBackward[initial.length - 1] = bId
      expectEq(orderIds(), singleBackward, 'c swapped below b')
      expectEq(keydown(window, { key: '.' }), true, '. matches again')
      expectEq(orderIds(), initial, 'c swapped back on top')

      // Adjacent pair {a, b}: the block keeps its internal order and moves
      // past the neighboring sprite as one unit.
      session.replaceSelection([a.id, b.id])
      expectEq(keydown(window, { key: '.' }), true, '. on the pair')
      expectEq(
        orderIds(),
        [...rest, String(c.id), String(a.id), String(b.id)],
        'adjacent pair moved up as one block',
      )
      expectEq(keydown(window, { key: ',' }), true, ', on the pair')
      expectEq(orderIds(), initial, 'adjacent pair moved back down as one block')
    })

    // -- dispatcher combo matching + guards ---------------------------------

    await assert('dispatcher: cmd+z undo, cmd+shift+z redo (case-insensitive, ctrl ≡ meta)', () => {
      const g = makeTestSprite('combo-g')
      doc.addSprite(g)
      session.replaceSelection([g.id])
      commitPreparedCommand(createDeleteSpritesCommand([g.id]))
      const afterExec = orderIds()
      expectEq(
        keydown(window, { key: 'z', metaKey: true }),
        true,
        'cmd+z matches and preventDefaults',
      )
      expectEq(orderIds(), [...afterExec, String(g.id)], 'cmd+z undid the delete')
      expectEq(
        keydown(window, { key: 'Z', metaKey: true, shiftKey: true }),
        true,
        'cmd+shift+Z (capital key) matches',
      )
      expectEq(orderIds(), afterExec, 'cmd+shift+Z redid the delete')
      expectEq(
        keydown(window, { key: 'Z', metaKey: true, shiftKey: true }),
        false,
        'redo unavailable → no match, no preventDefault',
      )
      expectEq(redoableCount(), 0, 'no-op redo left the redo stack empty')
      expectEq(
        keydown(window, { key: 'z', ctrlKey: true }),
        true,
        'ctrl+z matches via meta normalization',
      )
      expectEq(orderIds(), [...afterExec, String(g.id)], 'ctrl+z undid the delete again')
      const undoableBefore = undoableCount()
      // Plain z holds the resolution map instead.
      keydown(window, { key: 'z' })
      keyup(window, { key: 'z' })
      expectEq(undoableCount(), undoableBefore, 'plain z did not undo')
    })

    await assert('editable targets keep native text undo (no hotkey fires)', () => {
      const undoableBefore = undoableCount()
      const redoableBefore = redoableCount()
      const textarea = document.createElement('textarea')
      document.body.appendChild(textarea)
      try {
        expectEq(
          keydown(textarea, { key: 'z', metaKey: true }),
          false,
          'cmd+z on a textarea is not hijacked',
        )
        expectEq(undoableCount(), undoableBefore, 'no document undo from the textarea')
        expectEq(redoableCount(), redoableBefore, 'no document redo path touched')
        expectEq(keydown(textarea, { key: 'd' }), false, 'd on a textarea is not hijacked either')
      } finally {
        textarea.remove()
      }
    })

    // -- user configuration -------------------------------------------------

    await assert('defaults: no two bindings share a combo within one scope', () => {
      for (const binding of hotkeyBindings) {
        const clash = conflictsFor(binding.id, binding.defaultCombo).map((b) => b.id)
        expectEq(clash, [], `default conflicts of ${binding.id}`)
      }
    })

    await assert('a rebind dispatches, retires the old key, and persists', async () => {
      setCombo('select-tool', { key: 'q', modifiers: [] })
      expectEq(isModified('select-tool'), true, 'select-tool marked modified')
      expectEq(hotkeyLabel('select-tool'), 'Q', 'label follows the override')
      session.setActiveTool('brush')
      expectEq(keydown(window, { key: 'q' }), true, 'q matches')
      expectEq(session.activeTool.value, 'select', 'q switched to the select tool')
      session.setActiveTool('brush')
      expectEq(keydown(window, { key: 's' }), false, 's no longer matches')
      expectEq(session.activeTool.value, 'brush', 's left the tool alone')
      await nextTick()
      const raw = localStorage.getItem(HOTKEY_STORAGE_KEY)
      const reloaded = sanitizeStoredOverrides(raw === null ? null : JSON.parse(raw))
      expectEq(
        reloaded.overrides['select-tool'],
        { key: 'q', modifiers: [] },
        'override stored and survives a sanitizing reload',
      )
      setCombo('select-tool', { key: 'S', modifiers: [] })
      expectEq(isModified('select-tool'), false, 'assigning the default drops the override')
    })

    await assert('conflicts are same-scope only; session keys over global ones are notes', () => {
      expectEq(
        conflictsFor('select-tool', { key: 'b', modifiers: [] }).map((b) => b.id),
        ['brush-paint'],
        'global b conflicts with the global brush-paint',
      )
      expectEq(
        conflictsFor('liquify-mode-warp', { key: 'b', modifiers: [] }).map((b) => b.id),
        ['liquify-mode-bloat'],
        'liquify b conflicts only inside the liquify scope',
      )
      expectEq(
        conflictsFor('liquify-mode-warp', { key: 's', modifiers: [] }).map((b) => b.id),
        [],
        'a liquify key may reuse a global key',
      )
      expectEq(
        overriddenBy('liquify-mode-bloat').map((b) => b.id),
        ['brush-paint'],
        'liquify bloat is noted as taking b from brush-paint',
      )
      expectEq(
        overriddenBy('magic-mask-removing-back').map((b) => b.id),
        ['magic-mask-cancel', 'cancel-work'],
        'grow-step esc is noted as taking esc from the session cancel',
      )
      expectEq(
        overriddenBy('magic-mask-remove').map((b) => b.id),
        ['turn-3d-tool'],
        'magic mask r is noted as taking r from the 3D Turn tool',
      )
    })

    await assert('reassign leaves the other binding unbound; reset restores defaults', () => {
      unbind('brush-paint')
      setCombo('select-tool', { key: 'b', modifiers: [] })
      expectEq(comboFor('brush-paint'), null, 'brush-paint unbound')
      expectEq(hotkeyLabel('brush-paint'), '', 'an unbound binding has no label')
      session.setActiveTool('brush')
      keydown(window, { key: 'b' })
      expectEq(session.activeTool.value, 'select', 'b now runs select-tool')
      resetHotkey('brush-paint')
      expectEq(comboFor('brush-paint'), { key: 'b', modifiers: [] }, 'brush-paint reset')
      resetAllHotkeys()
      expectEq(
        hotkeyBindings.filter((b) => isModified(b.id)).map((b) => b.id),
        [],
        'reset all leaves nothing modified',
      )
    })

    await assert('stored overrides are sanitized on read', () => {
      const clean = sanitizeStoredOverrides({
        version: 1,
        overrides: {
          'no-such-binding': { key: 'a', modifiers: [] },
          undo: { key: 'Y', modifiers: ['ctrl'] },
          redo: { key: 5, modifiers: [] },
          'select-tool': null,
          'save-project': { key: 's', modifiers: ['hyper'] },
          'zoom-to-fit': { key: 'Shift', modifiers: [] },
        },
      })
      expectEq(
        clean.overrides,
        { undo: { key: 'y', modifiers: ['meta'] }, 'select-tool': null },
        'only valid entries survive, ctrl folds into meta',
      )
      expectEq(
        sanitizeStoredOverrides({ version: 99, overrides: {} }).overrides,
        {},
        'foreign version',
      )
      expectEq(sanitizeStoredOverrides('garbage').overrides, {}, 'garbage')
    })

    await assert('the open shortcuts dialog pauses every hotkey', () => {
      session.setActiveTool('brush')
      shortcutsDialog.openShortcuts()
      try {
        expectEq(keydown(window, { key: 's' }), false, 's ignored while the dialog is open')
        expectEq(session.activeTool.value, 'brush', 'tool unchanged')
      } finally {
        shortcutsDialog.closeShortcuts()
      }
      expectEq(keydown(window, { key: 's' }), true, 's dispatches again once closed')
    })

    await assert('the eyedropper follows its rebound hold key', () => {
      setCombo('eyedropper-hold', { key: 'i', modifiers: [] })
      session.setActiveTool('brush')
      keydown(window, { key: 'w' })
      expectEq(session.eyedropperActive.value, false, 'w no longer arms')
      keydown(window, { key: 'i' })
      expectEq(session.eyedropperActive.value, true, 'i arms')
      keyup(window, { key: 'i' })
      expectEq(session.eyedropperActive.value, false, 'releasing i disarms')
      resetHotkey('eyedropper-hold')
    })

    await assert('combo formatting and refused combos', () => {
      expectEq(formatCombo({ key: 'z', modifiers: ['meta', 'shift'] }), '⇧⌘Z', 'shift+meta+z')
      expectEq(formatCombo({ key: 'enter', modifiers: ['alt'] }), '⌥⏎', 'alt+enter')
      expectEq(formatCombo({ key: 'escape', modifiers: [] }), 'esc', 'escape')
      expectEq(formatCombo({ key: ',', modifiers: [] }), ',', 'comma')
      expectEq(refusalReason({ key: 'w', modifiers: ['meta'] }) !== null, true, 'cmd+w refused')
      expectEq(refusalReason({ key: 's', modifiers: ['meta'] }), null, 'cmd+s allowed')
    })
  } finally {
    restore()
    // Let the deferred localStorage writes of restore() (and any paused
    // VueUse storage watchers) settle before handing control back.
    await nextTick()
  }

  logResults('hotkeys', results)
  return results
}
