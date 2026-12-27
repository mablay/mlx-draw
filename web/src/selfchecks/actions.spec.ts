// src/selfchecks/actions.spec.ts
//
// Application action registry self-check.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real stores (document, command stack, session state,
// jobs) and snapshot-and-restores everything it touches — no wipe.
// Asserts: representative action payloads survive a JSON round-trip
// unchanged (the serializability contract), dispatch revalidates
// availability (an unavailable intent resolves to a structured rejection
// instead of applying or throwing; an available one applies), synchronous
// document actions commit before the returned promise settles, hotkey
// bindings and direct dispatch produce the same command/state for the same
// payload, the non-command rename actions leave no history entry, the
// slot-move action commits exactly one reorderSprites command, and the
// semantic job-cancel action is only available while a submission runs.
// The raster actions (`sprite-fill`, `sprite-paint-stroke`) are covered
// too: application and undo/redo round-trips, no-op truth (solid fill,
// byte-neutral stroke — no revision, no history, redo branch preserved),
// unknown/pending/frame target rejection, and rejection while a live
// pointer stroke holds the target sprite.

import Konva from 'konva'
import type { CheckResult } from './hotkeys.spec'
import type { GroupId, JobId, SpriteId } from '@/types/canvas'
import type { Action } from '@/types/action'
import { hotkeyBindings } from '@/hotkeys/registry'
import { dispatchAction, isAvailable } from '@/application/actions'
import { apiVersion, describeAction, dispatch, listActions } from '@/application/agentBridge'
import { documentRevision } from '@/application/journal'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import type { CanvasSprite } from '@/types/canvas'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { useBrushEngine } from '@/composables/useBrushEngine'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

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

/** Every HotkeyId-free payload shape the registry resolves: one per payload family. */
function representativeActions(ids: { a: string; b: string }): Action[] {
  return [
    { type: 'sprite-delete', spriteIds: [ids.a as SpriteId] },
    {
      type: 'sprite-transform',
      updates: [
        {
          spriteId: ids.a as SpriteId,
          before: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          after: { x: 12.5, y: -3, scaleX: 2, scaleY: 0.5, rotation: 45 },
        },
      ],
    },
    {
      type: 'sprite-create-empty',
      x: 1,
      y: 2,
      width: 256,
      height: 256,
    },
    {
      type: 'object-remove',
      spriteId: ids.a as SpriteId,
      points: [{ x: 4, y: 4, label: 1 }],
      grow: 3,
      fade: 6,
    },
    {
      type: 'object-isolate',
      rect: { x: 0, y: 0, width: 64, height: 64 },
      points: [
        { x: 8, y: 8, label: 1 },
        { x: 30, y: 30, label: 0 },
      ],
    },
    { type: 'zorder-move-sprite', spriteId: ids.a as SpriteId, targetIndex: 3 },
    { type: 'zorder-nudge', step: -1 },
    { type: 'selection-set', spriteIds: [ids.a as SpriteId] },
    { type: 'sprite-set-opacity', spriteId: ids.a as SpriteId, opacity: 0.5 },
    { type: 'sprite-set-effect', spriteId: ids.a as SpriteId, effect: 'blur', value: 2 },
    { type: 'group-set-visibility', groupId: ids.b as GroupId, visible: false },
    { type: 'sprite-fill', spriteId: ids.a as SpriteId, color: '#00aaff' },
    {
      type: 'sprite-paint-stroke',
      target: { kind: 'sprite-content', spriteId: ids.a as SpriteId, color: '#ff8800' },
      settings: { sizeRatio: 0.5, hardness: 1, opacity: 0.5 },
      points: [
        { x: 8, y: 8 },
        { x: 12, y: 8 },
      ],
    },
    {
      type: 'sprite-paint-stroke',
      target: { kind: 'sprite-alpha', spriteId: ids.a as SpriteId, mode: 'erase' },
      settings: { sizeRatio: 0.25, hardness: 0.5, opacity: 1 },
      points: [{ x: 4, y: 4 }],
    },
    {
      type: 'group-move-sprites',
      spriteIds: [ids.a as SpriteId],
      targetGroupId: ids.b as GroupId,
      targetIndex: 2,
    },
    { type: 'group-reorder-block', groupId: ids.b as GroupId, targetIndex: 0 },
    { type: 'sprite-rename', spriteId: ids.a as SpriteId, name: 'renamed' },
    { type: 'group-rename', groupId: ids.b as GroupId, name: 'G' },
    { type: 'viewport-pan-zoom', panX: 10, panY: -10, zoom: 1.25 },
    { type: 'viewport-zoom-fit-selection', spriteIds: [ids.a as SpriteId] },
    {
      type: 'job-redraw',
      spriteIds: [ids.a as SpriteId],
      params: {
        prompt: 'a red cube',
        seed: 7,
        seedMode: 'fixed',
        model: 'test-model',
        paddingPercent: 3,
        retainPercent: 25,
        effort: 8,
      },
    },
    { type: 'history-undo' },
    { type: 'history-redo' },
    { type: 'job-cancel-active' },
    { type: 'project-new' },
    { type: 'project-save', name: 'Sketch' },
    { type: 'project-open', fileName: 'Sketch.webp' },
  ]
}

export async function runActionsSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const toast = useToastStore()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const panZoomSnapshot = { ...doc.canvasSettings.value }
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveGroups = doc.groups.value
    liveGroups.length = 0
    liveGroups.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    doc.setPanZoom(panZoomSnapshot.panX, panZoomSnapshot.panY, panZoomSnapshot.zoom)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
  }

  const orderIds = (): string[] => doc.sprites.value.map((o) => String(o.id))
  const undoableCount = (): number => stack.stack.value.undoable.length

  try {
    // -- payload serializability --------------------------------------------

    await assert('representative action payloads survive a JSON round-trip', () => {
      const ids = {
        a: String(doc.sprites.value[0]?.id ?? 'a'),
        b: String(doc.groups.value[0]?.id ?? 'b'),
      }
      for (const action of representativeActions(ids)) {
        const roundTripped = JSON.parse(JSON.stringify(action)) as Action
        expectEq(roundTripped, action, `payload survives for "${action.type}"`)
      }
    })

    // -- availability ↔ dispatch rejection ----------------------------------

    await assert('unavailable actions reject without applying or throwing', async () => {
      session.clearSelection()
      const result = await dispatchAction({
        type: 'sprite-delete',
        spriteIds: [],
      })
      expectEq(result.status, 'rejected', 'empty delete payload rejects')
      expectEq(undoableCount(), undoableSnapshot.length, 'rejected dispatch pushed no command')

      const rename = await dispatchAction({
        type: 'sprite-rename',
        spriteId: 'missing-id' as SpriteId,
        name: 'x',
      })
      expectEq(rename.status, 'rejected', 'rename for a missing id rejects')

      const cancel = await dispatchAction({ type: 'job-cancel-active' })
      expectEq(cancel.status, 'rejected', 'cancel is unavailable without an active job')
      expectEq(
        isAvailable({ type: 'job-cancel-active' }),
        false,
        'availability mirrors the rejection',
      )
    })

    // -- dispatch applies synchronously --------------------------------------

    await assert('synchronous document actions commit before the promise settles', async () => {
      const target = doc.sprites.value[doc.sprites.value.length - 1]
      if (!target) throw new Error('fixture document has no sprite')
      session.replaceSelection([target.id])
      const before = undoableCount()
      const promise = dispatchAction({ type: 'sprite-delete', spriteIds: [target.id] })
      // By the time dispatchAction returns, the command is on the stack and
      // the initial exec has run.
      expectEq(undoableCount(), before + 1, 'command pushed synchronously')
      expectEq(orderIds().includes(String(target.id)), false, 'exec applied synchronously')
      const result = await promise
      expectEq(result.status, 'applied', 'result reports applied')
      stack.undo()
      expectEq(orderIds().includes(String(target.id)), true, 'undo restored the sprite')
    })

    // -- hotkey ↔ direct dispatch equivalence ---------------------------------

    await assert('hotkey run and direct dispatch produce the same command/state', async () => {
      const binding = hotkeyBindings.find((b) => b.id === 'delete-selected')
      if (!binding) throw new Error('delete-selected binding missing')
      const [a] = doc.sprites.value.slice(-1)
      if (!a) throw new Error('fixture document has no sprite')

      // Direct dispatch path.
      session.replaceSelection([a.id])
      const before = undoableCount()
      const direct = await dispatchAction({ type: 'sprite-delete', spriteIds: [a.id] })
      const orderAfterDirect = orderIds()
      expectEq(direct.status, 'applied', 'direct dispatch applied')
      expectEq(undoableCount(), before + 1, 'direct dispatch pushed one command')
      stack.undo()

      // Hotkey path: the binding resolves the same payload from the same
      // selection and must land in the identical state.
      session.replaceSelection([a.id])
      binding.run({
        event: new KeyboardEvent('keydown', { key: 'backspace', bubbles: true, cancelable: true }),
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expectEq(orderIds(), orderAfterDirect, 'hotkey produced the same document state')
      expectEq(undoableCount(), before + 1, 'hotkey pushed the same history depth')
      stack.undo()
    })

    // -- non-command transitions ----------------------------------------------

    await assert('rename dispatches the non-command transition (no history entry)', async () => {
      const target = doc.sprites.value[0]
      if (!target) throw new Error('fixture document has no sprite')
      const before = undoableCount()
      const result = await dispatchAction({
        type: 'sprite-rename',
        spriteId: target.id,
        name: 'Renamed',
      })
      expectEq(result.status, 'applied', 'rename applied')
      expectEq(undoableCount(), before, 'rename added no history entry')
      expectEq(doc.sprites.value.find((o) => o.id === target.id)?.name, 'Renamed', 'name applied')
    })

    await assert('slot-move dispatch commits exactly one reorderSprites command', async () => {
      const list = doc.sprites.value
      if (list.length < 2) throw new Error('fixture document has too few sprites')
      const from = list.length - 1
      const movedId = list[from]!.id
      const before = undoableCount()
      const result = await dispatchAction({
        type: 'zorder-move-sprite',
        spriteId: movedId,
        targetIndex: from - 1,
      })
      expectEq(result.status, 'applied', 'slot move applied')
      expectEq(undoableCount(), before + 1, 'exactly one command for one drop')
      stack.undo()
      expectEq(orderIds()[from], String(movedId), 'undo restored the z-order')
    })

    // -- agent bridge: discovery ---------------------------------------------

    await assert('bridge catalog is complete, sorted, and fully described with schemas', () => {
      expectEq(apiVersion, 1, 'api version is 1')
      const catalog = listActions()
      expectEq(
        catalog.every((row, index, all) => index === 0 || all[index - 1]!.type < row.type),
        true,
        'catalog sorted by type',
      )
      const unionTypes = representativeActionTypes()
      for (const type of unionTypes) {
        if (!catalog.some((row) => row.type === type)) {
          throw new Error(`catalog is missing "${type}"`)
        }
      }
      for (const row of catalog) {
        const described = describeAction(row.type)
        if (!described.ok)
          throw new Error(`describeAction failed for "${row.type}": ${described.error}`)
        if (!row.summary) throw new Error(`"${row.type}" has an empty summary`)
        if (described.summary !== row.summary) throw new Error(`"${row.type}" summary mismatch`)
        if (typeof described.jsonSchema.type !== 'string') {
          throw new Error(`"${row.type}" has no object JSON Schema`)
        }
      }
      const unknown = describeAction('no-such-action')
      expectEq(unknown.ok, false, 'unknown type rejected')
    })

    await assert(
      'representative payloads validate against their schemas and report availability',
      () => {
        const ids = {
          a: String(doc.sprites.value[0]?.id ?? 'a'),
          b: String(doc.groups.value[0]?.id ?? 'b'),
        }
        for (const action of representativeActions(ids)) {
          const described = describeAction(action.type, action)
          if (!described.ok) {
            throw new Error(
              `representative "${action.type}" failed its schema: ${JSON.stringify(described.issues)}`,
            )
          }
          if (typeof described.available !== 'boolean') {
            throw new Error(`"${action.type}" did not report candidate availability`)
          }
        }
        const malformed = describeAction('sprite-delete', {
          type: 'sprite-delete',
          spriteIds: 'not-a-list',
        })
        expectEq(malformed.ok, false, 'malformed candidate rejected')
        if (malformed.ok || !malformed.issues || malformed.issues.length === 0) {
          throw new Error('malformed candidate carried no issues')
        }
      },
    )

    await assert('stroke target schema: content erase carries no color', () => {
      const id = String(doc.sprites.value[0]?.id ?? 'a')
      const stroke = (target: unknown) =>
        describeAction('sprite-paint-stroke', {
          type: 'sprite-paint-stroke',
          target,
          settings: { sizeRatio: 0.1, hardness: 1, opacity: 1 },
          points: [{ x: 1, y: 1 }],
        }).ok
      const paint = { kind: 'sprite-content', spriteId: id, color: '#112233' }
      expectEq(stroke(paint), true, 'content paint without mode validates')
      expectEq(stroke({ ...paint, mode: 'paint' }), true, 'content paint with mode validates')
      expectEq(
        stroke({ kind: 'sprite-content', spriteId: id, mode: 'erase' }),
        true,
        'content erase validates',
      )
      expectEq(stroke({ ...paint, mode: 'erase' }), false, 'content erase with a color rejects')
      expectEq(
        stroke({ kind: 'sprite-content', spriteId: id }),
        false,
        'content target with neither color nor erase rejects',
      )
    })

    // -- agent bridge: strict dispatch ----------------------------------------

    await assert(
      'malformed bridge dispatch rejects without mutation or revision advance',
      async () => {
        const revisionBefore = documentRevision()
        const wrongShape = await dispatch({ type: 'sprite-delete', spriteIds: 'not-a-list' })
        expectEq(wrongShape.status, 'rejected', 'wrong payload shape rejects')
        expectEq((wrongShape.issues ?? []).length > 0, true, 'shape rejection carries issues')
        expectEq(wrongShape.revision, revisionBefore, 'no revision advance')

        const unknownType = await dispatch({ type: 'no-such-action' })
        expectEq(unknownType.status, 'rejected', 'unknown type rejects')
        expectEq(documentRevision(), revisionBefore, 'still no revision advance')

        const badOpacity = await dispatch({ type: 'sprite-set-opacity', spriteId: 42 })
        expectEq(badOpacity.status, 'rejected', 'non-string id rejects at the schema')
        expectEq(documentRevision(), revisionBefore, 'no mutation before schema validation')
      },
    )

    // -- selection-set ---------------------------------------------------------

    await assert(
      'selection-set applies, no-ops on the identical set, rejects unknown ids',
      async () => {
        const target = doc.sprites.value[0]
        if (!target) throw new Error('fixture document has no sprite')
        const revisionBefore = documentRevision()
        const applied = await dispatch({ type: 'selection-set', spriteIds: [String(target.id)] })
        expectEq(applied.status, 'applied', 'selection applied')
        expectEq(session.selectedSpriteIds.value.has(target.id), true, 'selection replaced')
        expectEq(documentRevision(), revisionBefore, 'selection-set never advances the revision')

        const noop = await dispatch({ type: 'selection-set', spriteIds: [String(target.id)] })
        expectEq(noop.status, 'no-op', 'identical set is a no-op')
        expectEq(documentRevision(), revisionBefore, 'no revision for the no-op')

        const rejected = await dispatch({
          type: 'selection-set',
          spriteIds: ['actions-spec-missing'],
        })
        expectEq(rejected.status, 'rejected', 'unknown id rejects')
        expectEq(
          session.selectedSpriteIds.value.has(target.id),
          true,
          'rejected dispatch mutated nothing',
        )
      },
    )

    // -- opacity actions --------------------------------------------------------

    await assert(
      'sprite-set-opacity no-ops on the current value and reports affected ids',
      async () => {
        const target = doc.sprites.value.find((sprite) => sprite.status.kind === 'idle')
        if (!target) throw new Error('fixture document has no idle sprite')
        const revisionBefore = documentRevision()
        const opacityBefore = target.opacity
        const noop = await dispatch({
          type: 'sprite-set-opacity',
          spriteId: String(target.id),
          opacity: target.opacity,
        })
        expectEq(noop.status, 'no-op', 'same value is a no-op')
        expectEq(documentRevision(), revisionBefore, 'no-op advanced no revision')
        expectEq(undoableCount(), undoableSnapshot.length, 'no-op added no history entry')

        const unknownId = await dispatch({
          type: 'sprite-set-opacity',
          spriteId: 'actions-spec-missing',
          opacity: 0.5,
        })
        expectEq(unknownId.status, 'rejected', 'unknown sprite id rejects')
        expectEq(documentRevision(), revisionBefore, 'no revision advance for the rejection')

        const applied = await dispatch({
          type: 'sprite-set-opacity',
          spriteId: String(target.id),
          opacity: 0.4,
        })
        expectEq(applied.status, 'applied', 'real change applied')
        expectEq(
          JSON.stringify(applied.affectedSpriteIds ?? []),
          JSON.stringify([String(target.id)]),
          'affected ids reported from the committed metadata',
        )
        expectEq(documentRevision(), revisionBefore + 1, 'revision advanced exactly once')
        expectEq(target.opacity, 0.4, 'value applied (clamped into 0..1)')
        stack.undo()
        expectEq(target.opacity, opacityBefore, 'undo restored the pre-change value')
      },
    )

    await assert('clamped zorder-nudge reports no-op instead of applied', async () => {
      const sprite = makeSpecSprite('nudge-clamp')
      doc.addSprite(sprite) // appended on top: forward nudge clamps at the list end
      session.replaceSelection([sprite.id])
      const result = await dispatchAction({ type: 'zorder-nudge', step: 1 })
      expectEq(result.status, 'no-op', 'forward nudge at the list end is a no-op')
      const applied = await dispatchAction({ type: 'zorder-nudge', step: -1 })
      expectEq(applied.status, 'applied', 'backward nudge applied')
      const affected = applied.status === 'applied' ? (applied.affectedSpriteIds ?? []) : []
      // One adjacent swap changes exactly two slots — the moved sprite and
      // the neighbor it displaced.
      expectEq(
        affected.map(String).includes(String(sprite.id)) && affected.length === 2,
        true,
        'nudge reports the ids whose z slot changed',
      )
      stack.undo()
      doc.removeSprite(sprite.id)
    })

    // -- raster actions: fill + stroke -----------------------------------------

    await assert('sprite-fill applies to idle sprites and round-trips undo/redo', async () => {
      const sprite = makeSpecSprite('fill')
      doc.addSprite(sprite)
      const revisionBefore = documentRevision()
      const result = await dispatch({
        type: 'sprite-fill',
        spriteId: String(sprite.id),
        color: '#123456',
      })
      expectEq(result.status, 'applied', 'fill applied')
      expectEq(
        JSON.stringify(result.affectedSpriteIds ?? []),
        JSON.stringify([String(sprite.id)]),
        'affected ids from the committed metadata',
      )
      expectEq(documentRevision(), revisionBefore + 1, 'revision advanced exactly once')
      expectEq(undoableCount(), undoableSnapshot.length + 1, 'fill pushed one command')
      const filled = sprite.content.ctx.getImageData(8, 8, 1, 1).data
      expectEq(
        [filled[0], filled[1], filled[2], filled[3]],
        [0x12, 0x34, 0x56, 255],
        'content replaced with the opaque color',
      )
      // Mask untouched (triplet mask is opaque white).
      expectEq(sprite.mask.ctx.getImageData(8, 8, 1, 1).data[3], 255, 'mask untouched')
      const filledBytes = sprite.content.ctx.getImageData(0, 0, 16, 16).data.slice()
      stack.undo()
      const restored = sprite.content.ctx.getImageData(8, 8, 1, 1).data
      expectEq(restored[3], 0, 'undo restored the transparent content')
      expectEq(documentRevision(), revisionBefore + 2, 'undo journaled its own transition')
      stack.redo()
      expectEq(
        JSON.stringify([...sprite.content.ctx.getImageData(0, 0, 16, 16).data]),
        JSON.stringify([...filledBytes]),
        'redo replays the fill byte-exactly',
      )
      stack.undo()
      doc.removeSprite(sprite.id)
    })

    await assert('sprite-fill on already-solid content is a no-op without history', async () => {
      const sprite = makeSpecSprite('fill-solid', { fill: '#00aaff' })
      doc.addSprite(sprite)
      const revisionBefore = documentRevision()
      const result = await dispatch({
        type: 'sprite-fill',
        spriteId: String(sprite.id),
        color: '#00aaff',
      })
      expectEq(result.status, 'no-op', 'solid fill is a no-op')
      expectEq(documentRevision(), revisionBefore, 'no revision advance')
      expectEq(undoableCount(), undoableSnapshot.length, 'no history entry')
      doc.removeSprite(sprite.id)
    })

    await assert('sprite-paint-stroke applies and reports the target sprite', async () => {
      const sprite = makeSpecSprite('stroke')
      doc.addSprite(sprite)
      const revisionBefore = documentRevision()
      const result = await dispatch({
        type: 'sprite-paint-stroke',
        target: { kind: 'sprite-content', spriteId: String(sprite.id), color: '#ff0000' },
        settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
        points: [
          { x: 8, y: 8 },
          { x: 10, y: 8 },
        ],
      })
      expectEq(result.status, 'applied', 'stroke applied')
      expectEq(
        JSON.stringify(result.affectedSpriteIds ?? []),
        JSON.stringify([String(sprite.id)]),
        'affected ids from the committed metadata',
      )
      expectEq(documentRevision(), revisionBefore + 1, 'revision advanced exactly once')
      const painted = sprite.content.ctx.getImageData(8, 8, 1, 1).data
      expectEq(
        [painted[0], painted[1], painted[2], painted[3]],
        [255, 0, 0, 255],
        'stroke painted the target color',
      )
      stack.undo()
      doc.removeSprite(sprite.id)
    })

    await assert('a byte-neutral stroke is a no-op and preserves the redo branch', async () => {
      const sprite = makeSpecSprite('stroke-noop', { transparentMask: true })
      doc.addSprite(sprite)
      // Build a redo branch: fill + undo.
      const fill = await dispatch({
        type: 'sprite-fill',
        spriteId: String(sprite.id),
        color: '#654321',
      })
      expectEq(fill.status, 'applied', 'fill applied')
      stack.undo()
      expectEq(stack.canRedo.value, true, 'redo branch exists before the no-op')
      const revisionBefore = documentRevision()
      const result = await dispatch({
        type: 'sprite-paint-stroke',
        target: { kind: 'sprite-alpha', spriteId: String(sprite.id), mode: 'erase' },
        settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
        points: [{ x: 8, y: 8 }],
      })
      expectEq(result.status, 'no-op', 'erase onto a fully transparent mask is a no-op')
      expectEq(documentRevision(), revisionBefore, 'no revision advance')
      expectEq(undoableCount(), undoableSnapshot.length, 'no history entry')
      expectEq(stack.canRedo.value, true, 'no-op did not clear the redo branch')
      stack.redo()
      stack.undo()
      doc.removeSprite(sprite.id)
    })

    await assert('raster actions reject unknown, pending, and frame targets', async () => {
      const revisionBefore = documentRevision()
      const pending = makeSpecSprite('pending', { status: 'pending' })
      const frame = makeSpecSprite('frame', { status: 'frame' })
      doc.addSprite(pending)
      doc.addSprite(frame)
      const cases: Action[] = [
        { type: 'sprite-fill', spriteId: 'actions-spec-missing' as SpriteId, color: '#112233' },
        {
          type: 'sprite-paint-stroke',
          target: {
            kind: 'sprite-content',
            spriteId: 'actions-spec-missing' as SpriteId,
            color: '#112233',
          },
          settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
          points: [{ x: 1, y: 1 }],
        },
        { type: 'sprite-fill', spriteId: pending.id, color: '#112233' },
        {
          type: 'sprite-paint-stroke',
          target: { kind: 'sprite-content', spriteId: pending.id, color: '#112233' },
          settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
          points: [{ x: 1, y: 1 }],
        },
        { type: 'sprite-fill', spriteId: frame.id, color: '#112233' },
        {
          type: 'sprite-paint-stroke',
          target: { kind: 'sprite-content', spriteId: frame.id, color: '#112233' },
          settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
          points: [{ x: 1, y: 1 }],
        },
      ]
      try {
        for (const action of cases) {
          const result = await dispatch(action)
          expectEq(result.status, 'rejected', `${action.type} target rejected`)
        }
      } finally {
        doc.removeSprite(pending.id)
        doc.removeSprite(frame.id)
      }
      expectEq(documentRevision(), revisionBefore, 'no revision advance for rejections')
      expectEq(undoableCount(), undoableSnapshot.length, 'no history entries for rejections')
    })

    await assert('a conflicting live pointer stroke rejects semantic fill and stroke', async () => {
      const sprite = makeSpecSprite('conflict')
      doc.addSprite(sprite)
      const stage = new Konva.Stage({
        container: document.createElement('div'),
        width: 256,
        height: 256,
      })
      try {
        const world = new Konva.Layer()
        stage.add(world)
        const group = new Konva.Group({ name: `sprite-${sprite.id}` })
        world.add(group)
        const engine = useBrushEngine()
        const started = engine.beginStroke(
          { kind: 'sprite-content', spriteId: sprite.id, mode: 'paint' },
          { sizeRatio: 0.1, hardness: 1, opacity: 1 },
          { x: 8, y: 8 },
          stage,
        )
        expectEq(started, true, 'pointer stroke started on the sprite')
        const revisionBefore = documentRevision()
        const stroke = await dispatch({
          type: 'sprite-paint-stroke',
          target: { kind: 'sprite-content', spriteId: String(sprite.id), color: '#ff0000' },
          settings: { sizeRatio: 0.5, hardness: 1, opacity: 1 },
          points: [{ x: 8, y: 8 }],
        })
        expectEq(stroke.status, 'rejected', 'semantic stroke rejects on the same sprite')
        const fill = await dispatch({
          type: 'sprite-fill',
          spriteId: String(sprite.id),
          color: '#112233',
        })
        expectEq(fill.status, 'rejected', 'semantic fill rejects on the same sprite')
        expectEq(documentRevision(), revisionBefore, 'no mutation during the conflict')
        engine.cancelStroke()
        expectEq(engine.isActive, false, 'pointer stroke cancelled')
      } finally {
        stage.destroy()
      }
      doc.removeSprite(sprite.id)
    })
    await assert('project-save failure resolves rejected while the toast is retained', async () => {
      const revisionBefore = documentRevision()
      const createObjectUrl = URL.createObjectURL
      URL.createObjectURL = () => {
        throw new Error('actions-spec save failure')
      }
      try {
        const result = await dispatch({ type: 'project-save' })
        expectEq(result.status, 'rejected', 'save failure resolves rejected')
        expectEq(result.revision, revisionBefore, 'project-save never advances the revision')
        expectEq(
          toast.messages.some((message) => message.message.startsWith('Save failed:')),
          true,
          'failure toast retained',
        )
      } finally {
        URL.createObjectURL = createObjectUrl
      }
    })
  } finally {
    restore()
  }

  logResults('actions', results)
  return results
}

/** The action types the representative payloads cover — the catalog must be a superset. */
function representativeActionTypes(): string[] {
  return [...new Set(representativeActions({ a: 'x', b: 'y' }).map((action) => action.type))]
}

/** A fresh idle sprite for in-check list mutations (restored by the spec's snapshot). */
function makeSpecSprite(
  label: string,
  options: {
    status?: 'idle' | 'pending' | 'frame'
    fill?: string
    transparentMask?: boolean
  } = {},
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(16, 16)
  if (options.fill) {
    triplet.content.ctx.fillStyle = options.fill
    triplet.content.ctx.fillRect(0, 0, 16, 16)
    triplet.content.markDirty()
  }
  if (options.transparentMask) {
    triplet.mask.ctx.globalCompositeOperation = 'destination-out'
    triplet.mask.ctx.fillStyle = 'rgba(255, 255, 255, 1)'
    triplet.mask.ctx.fillRect(0, 0, 16, 16)
    triplet.mask.ctx.globalCompositeOperation = 'source-over'
    triplet.mask.markDirty()
  }
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  return {
    id: `actions-spec-${label}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status:
      options.status === 'pending'
        ? { kind: 'pending', jobId: 'actions-spec-job' as JobId }
        : options.status === 'frame'
          ? { kind: 'frame' }
          : { kind: 'idle' },
    provenance: null,
  }
}
