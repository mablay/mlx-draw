// src/selfchecks/command-stack.spec.ts
//
// Command-stack self-check: FIFO cap and linear-branch behavior, the
// 'nonRedoable' undo outcome discarding the whole redo branch, the
// declared selection policies of every command factory (build-time
// declaration) plus their central application by the stack (runtime), and
// the execute→undo→redo byte/transform equivalence of the paint-stroke and
// transform commands — including the brush engine's detached after
// raster: nothing is written to the live document raster or the write
// funnel before the command is pushed.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import Konva from 'konva'
import type { CanvasSprite, RasterSurface, SpriteId, Transform } from '@/types/canvas'
import { createCommandId, type TransformSpritesCommand } from '@/types/command'
import { identityTransform } from '@/canvas/geometry'
import { cloneRasterSurface } from '@/canvas/raster'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { createTransformSpritesCommand } from '@/composables/useTransformCommand'
import { createDeleteSpritesCommand } from '@/composables/useDeleteSpritesCommand'
import { createDuplicateSpritesCommand } from '@/composables/useDuplicateSpritesCommand'
import { createFlattenSpriteCommand } from '@/composables/useFlattenSpriteCommand'
import { createInvertSpriteMaskCommand } from '@/composables/useInvertSpriteMaskCommand'
import {
  createCreateGroupCommand,
  createDeleteGroupCommand,
  createMoveSpritesBetweenGroupsCommand,
  createReorderGroupCommand,
} from '@/composables/useGroupCommands'
import {
  createCopyWithinMaskCommand,
  createIsolateWithinMaskCommand,
  createRemoveWithinMaskCommand,
} from '@/composables/useWithinMaskCommand'
import { createEmptySpriteCommand } from '@/composables/useCreateEmptySpriteCommand'
import { createImportImageCommand } from '@/composables/useImportImageCommand'
import { useBrushEngine } from '@/composables/useBrushEngine'
import { commitPreparedCommand } from '@/application/commit'
import { createEmptySprite } from '@/canvas/sprite'
import type { BrushSettings } from '@/types/brush'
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

function makeAssert(
  results: CheckResult[],
): (name: string, fn: () => void | Promise<void>) => Promise<void> {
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

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function filledSurface(width: number, height: number, fill: string): RasterSurface {
  const surface = createSurface(width, height)
  surface.ctx.fillStyle = fill
  surface.ctx.fillRect(0, 0, width, height)
  surface.markDirty()
  return surface
}

function bytesOf(surface: RasterSurface): Uint8ClampedArray {
  return surface.ctx.getImageData(0, 0, surface.width, surface.height).data
}

function expectBytesEqual(a: RasterSurface, b: RasterSurface, label: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${label}: dims differ (${a.width}×${a.height} vs ${b.width}×${b.height})`)
  }
  const da = bytesOf(a)
  const db = bytesOf(b)
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) {
      throw new Error(`${label}: byte ${i} differs (actual ${da[i]}, expected ${db[i]})`)
    }
  }
}

function expectBytesDiffer(a: RasterSurface, b: RasterSurface, label: string): void {
  try {
    expectBytesEqual(a, b, label)
  } catch {
    return
  }
  throw new Error(`${label}: surfaces are byte-identical, expected a difference`)
}

/** Transform at position x (everything else identity) — makes every
 *  transform command in the cap/branch scenario unique. */
function transformAt(x: number): Transform {
  return { ...identityTransform(), x }
}

function makeSprite(id: string, size = 16): CanvasSprite {
  return {
    id: id as SpriteId,
    name: null,
    content: filledSurface(size, size, 'rgb(60, 60, 60)'),
    mask: filledSurface(size, size, 'rgb(255, 255, 255)'),
    composite: createSurface(size, size),
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

/** Uniform-alpha surface — the mask-stroke fixture needs a semi-transparent
 *  mask so a reveal stroke actually changes bytes. */
function alphaSurface(size: number, alpha: number): RasterSurface {
  const surface = createSurface(size, size)
  const data = surface.ctx.createImageData(size, size)
  for (let i = 0; i < data.data.length; i += 4) {
    data.data[i] = 255
    data.data[i + 1] = 255
    data.data[i + 2] = 255
    data.data[i + 3] = alpha
  }
  surface.ctx.putImageData(data, 0, 0)
  surface.markDirty()
  return surface
}

/** Snapshot/restore helpers shared by every scenario: the spec mutates the
 *  real stores and always puts them back exactly. */
interface SpecContext {
  doc: ReturnType<typeof useDocumentStore>
  stack: ReturnType<typeof useCommandStack>
  session: ReturnType<typeof useSessionState>
  restore(): void
  /** Reset the document to `count` fresh loose sprites; returns their ids. */
  fresh(count: number): SpriteId[]
  selected(): SpriteId[]
}

function makeContext(): SpecContext {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((g) => ({ ...g, spriteIds: [...g.spriteIds] }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  return {
    doc,
    stack,
    session,
    restore() {
      const list = doc.sprites.value
      list.length = 0
      list.push(...spritesSnapshot)
      const liveGroups = doc.groups.value
      liveGroups.length = 0
      liveGroups.push(...groupsSnapshot)
      session.replaceSelection(selectionSnapshot)
      const liveUndoable = stack.stack.value.undoable
      liveUndoable.length = 0
      liveUndoable.push(...undoableSnapshot)
      const liveRedoable = stack.stack.value.redoable
      liveRedoable.length = 0
      liveRedoable.push(...redoableSnapshot)
    },
    fresh(count) {
      doc.sprites.value.length = 0
      doc.groups.value.length = 0
      const created: SpriteId[] = []
      for (let i = 0; i < count; i++) {
        const sprite = makeSprite(`cmdstack-spec-${Math.random().toString(36).slice(2, 8)}`)
        doc.addSprite(sprite)
        created.push(sprite.id)
      }
      session.clearSelection()
      return created
    },
    selected() {
      return [...session.selectedSpriteIds.value]
    },
  }
}

export async function runCommandStackSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  await runCapBranchAndOutcomeChecks(assert)
  await runSelectionPolicyChecks(assert)
  await runPaintTransformEquivalenceChecks(assert)

  logResults('command-stack', results)
  return results
}

// ---------------------------------------------------------------------------
// Cap, branch, and undo outcome
// ---------------------------------------------------------------------------

async function runCapBranchAndOutcomeChecks(
  assert: (name: string, fn: () => void | Promise<void>) => Promise<void>,
): Promise<void> {
  const ctx = makeContext()
  const { doc, stack } = ctx

  try {
    await assert('stack cap trims FIFO and keeps exactly 200 commands', () => {
      stack.clear()
      const [id] = ctx.fresh(1)
      for (let i = 0; i < 201; i++) {
        commitPreparedCommand(
          createTransformSpritesCommand([
            { spriteId: id!, before: transformAt(i), after: transformAt(i + 1) },
          ]),
        )
      }
      expectEq(stack.stack.value.undoable.length, 200, 'cap keeps exactly 200 commands')
      stack.undo()
      expectEq(
        doc.sprites.value[0]!.transform.x,
        200,
        'undo replays the newest kept command (the 201st was trimmed)',
      )
    })

    await assert('push clears the redo branch (linear history)', () => {
      expectEq(stack.stack.value.redoable.length, 1, 'the previous undo left a redo branch')
      const [id] = ctx.fresh(1)
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: id!, before: transformAt(0), after: transformAt(0.5) },
        ]),
      )
      expectEq(stack.stack.value.redoable.length, 0, 'push cleared the redo branch')
    })

    await assert('nonRedoable undo outcome consumes the command and skips the redo branch', () => {
      stack.clear()
      const [id] = ctx.fresh(1)
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: id!, before: transformAt(0), after: transformAt(1) },
        ]),
      )
      const terminal: TransformSpritesCommand = {
        id: createCommandId(),
        kind: 'transformSprites',
        spriteIds: [id!],
        transformBefore: [transformAt(1)],
        transformAfter: [transformAt(2)],
        quarterTurns: [0],
        createdSpriteIds: [],
        deletedSpriteIds: [],
        modifiedSpriteIds: [id!],
        exec: () => doc.applyTransforms([{ spriteId: id!, transform: transformAt(2) }]),
        undo: () => {
          doc.applyTransforms([{ spriteId: id!, transform: transformAt(1) }])
          return 'nonRedoable'
        },
      }
      stack.push(terminal)
      expectEq(doc.sprites.value[0]!.transform.x, 2, 'terminal exec applied')
      stack.undo()
      expectEq(doc.sprites.value[0]!.transform.x, 1, 'terminal undo still transitions the document')
      expectEq(
        stack.stack.value.redoable.length,
        0,
        'nonRedoable command never reaches the redo branch',
      )
      expectEq(stack.stack.value.undoable.length, 1, 'the consumed command left the history')
      stack.undo()
      expectEq(doc.sprites.value[0]!.transform.x, 0, 'earlier commands stay undoable')
      expectEq(stack.stack.value.redoable.length, 1, 'normal undo still reaches the redo branch')
    })

    await assert('nonRedoable undo discards a pre-existing redo branch', () => {
      stack.clear()
      const [id] = ctx.fresh(1)
      // A: normal (0→1); T: terminal (1→2); B: normal (2→3). Undoing B
      // leaves a redo branch; undoing the terminal command below it then
      // discards that branch.
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: id!, before: transformAt(0), after: transformAt(1) },
        ]),
      )
      const terminal: TransformSpritesCommand = {
        id: createCommandId(),
        kind: 'transformSprites',
        spriteIds: [id!],
        transformBefore: [transformAt(1)],
        transformAfter: [transformAt(2)],
        quarterTurns: [0],
        createdSpriteIds: [],
        deletedSpriteIds: [],
        modifiedSpriteIds: [id!],
        exec: () => doc.applyTransforms([{ spriteId: id!, transform: transformAt(2) }]),
        undo: () => {
          doc.applyTransforms([{ spriteId: id!, transform: transformAt(1) }])
          return 'nonRedoable'
        },
      }
      stack.push(terminal)
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: id!, before: transformAt(2), after: transformAt(3) },
        ]),
      )
      stack.undo() // normal: redo branch now holds this command
      expectEq(stack.stack.value.redoable.length, 1, 'redo branch populated')
      stack.undo() // terminal: discards the redo branch too
      expectEq(stack.stack.value.redoable.length, 0, 'redo branch discarded')
      expectEq(stack.stack.value.undoable.length, 1, 'only the first command remains undoable')
      expectEq(doc.sprites.value[0]!.transform.x, 1, 'document at the terminal undo state')
      stack.redo()
      expectEq(doc.sprites.value[0]!.transform.x, 1, 'redo is dead after the discard')
    })
  } finally {
    ctx.restore()
  }
}

// ---------------------------------------------------------------------------
// Selection policies
// ---------------------------------------------------------------------------

async function runSelectionPolicyChecks(
  assert: (name: string, fn: () => void | Promise<void>) => Promise<void>,
): Promise<void> {
  const ctx = makeContext()
  const { doc, stack, session } = ctx

  try {
    await assert('factories declare their selection policies at build time', () => {
      const [a, b] = ctx.fresh(3)
      expectEq(
        createTransformSpritesCommand([]),
        null,
        'transform: no-change gesture builds nothing',
      )
      expectEq(
        createTransformSpritesCommand([
          { spriteId: a!, before: identityTransform(), after: transformAt(5) },
        ])?.selectionOnExec,
        undefined,
        'transform: preserve on exec',
      )
      expectEq(
        createDeleteSpritesCommand([a!])?.selectionOnExec,
        { remove: [a!], fallback: b! },
        'delete: remove policy on exec',
      )
      expectEq(
        createDeleteSpritesCommand([a!])?.selectionOnUndo,
        undefined,
        'delete: preserve on undo',
      )
      const duplicate = createDuplicateSpritesCommand([a!])
      expectEq(
        duplicate?.selectionOnExec,
        { replace: duplicate?.createdSpriteIds },
        'duplicate: select the copies on exec',
      )
      expectEq(
        duplicate?.selectionOnUndo,
        { replace: [a!] },
        'duplicate: restore the sources on undo',
      )
      expectEq(
        createFlattenSpriteCommand(a!)?.selectionOnExec,
        undefined,
        'flatten: preserve on exec',
      )
      expectEq(
        createInvertSpriteMaskCommand([a!])?.selectionOnUndo,
        undefined,
        'invert mask: preserve on undo',
      )
      const groupIds = ctx.fresh(2)
      expectEq(
        createCreateGroupCommand(groupIds)?.selectionOnExec,
        undefined,
        'createGroup: preserve on exec',
      )
      const gid = doc.createGroups(groupIds)
      expectEq(
        createDeleteGroupCommand(gid)?.selectionOnExec,
        { remove: groupIds, fallback: null },
        'deleteGroup: remove members on exec',
      )
      doc.dissolveGroup(gid)
      expectEq(
        createMoveSpritesBetweenGroupsCommand([groupIds[0]!], gid, 0)?.selectionOnExec,
        undefined,
        'moveBetweenGroups: preserve on exec',
      )
      expectEq(
        createReorderGroupCommand(gid, 1)?.selectionOnUndo,
        undefined,
        'reorderGroup: preserve on undo',
      )
      const blank = createEmptySprite(8, 8, identityTransform())
      expectEq(
        createEmptySpriteCommand(blank)?.selectionOnExec,
        { replace: [blank.id] },
        'empty sprite: select the new sprite on exec',
      )
      expectEq(
        createImportImageCommand(blank)?.selectionOnUndo,
        undefined,
        'import image: preserve on undo',
      )
      // Magic Mask commands: Copy, Remove and Isolate, with and without a source sprite.
      const [ma] = ctx.fresh(1)
      const frameSpriteId = 'cmdstack-spec-frame' as SpriteId
      const cutout = createEmptySprite(8, 8, { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 })
      const patch = createEmptySprite(8, 8, { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 })
      const copy = createCopyWithinMaskCommand(cutout, frameSpriteId, ma!)
      expectEq(
        copy.selectionOnExec,
        { replace: [cutout.id] },
        'copyWithinMask: select the cut-out on exec',
      )
      expectEq(copy.deletedSpriteIds, [], 'copyWithinMask: keeps the source')
      expectEq(copy.selectionOnUndo, { replace: [ma!] }, 'copyWithinMask: reselect the source')
      const loose = createCopyWithinMaskCommand(cutout, frameSpriteId, null)
      expectEq(loose.selectionOnUndo, { clear: true }, 'cut-out without a source: clear on undo')
      const remove = createRemoveWithinMaskCommand(patch, frameSpriteId, ma!)
      expectEq(remove.kind, 'removeWithinMask', 'removeWithinMask: kind')
      expectEq(
        remove.selectionOnExec,
        { replace: [patch.id] },
        'removeWithinMask: select the patch',
      )
      expectEq(remove.selectionOnUndo, { replace: [ma!] }, 'removeWithinMask: reselect the source')
      const isolate = createIsolateWithinMaskCommand(patch, cutout, frameSpriteId, null)
      expectEq(isolate.kind, 'isolateWithinMask', 'isolateWithinMask: kind')
      expectEq(
        isolate.createdSpriteIds,
        [patch.id, cutout.id],
        'isolateWithinMask: patch then cut-out',
      )
      expectEq(
        isolate.selectionOnExec,
        { replace: [cutout.id] },
        'isolateWithinMask: select the cut-out',
      )
      expectEq(isolate.selectionOnUndo, { clear: true }, 'isolate without a source: clear on undo')
    })

    await assert('remove and isolate stack above the source and round-trip undo/redo', () => {
      const [below, src, above] = ctx.fresh(3)
      const order = (): SpriteId[] => doc.sprites.value.map((o) => o.id)
      const transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
      const addFrame = (): SpriteId => {
        const frame = createEmptySprite(8, 8, transform)
        frame.status = { kind: 'frame' }
        doc.addSprite(frame)
        return frame.id
      }

      const patch = createEmptySprite(8, 8, transform)
      const cutout = createEmptySprite(8, 8, transform)
      let frameId = addFrame()
      session.replaceSelection([src!])
      commitPreparedCommand(createIsolateWithinMaskCommand(patch, cutout, frameId, src!))
      const isolated = [below!, src!, patch.id, cutout.id, above!]
      expectEq(order(), isolated, 'isolate: source, patch, cut-out; the frame consumed')
      expectEq(ctx.selected(), [cutout.id], 'isolate: the cut-out is selected')
      stack.undo()
      expectEq(order(), [below!, src!, above!], 'isolate undo removes both, frame stays gone')
      expectEq(ctx.selected(), [src!], 'isolate undo reselects the source')
      stack.redo()
      expectEq(order(), isolated, 'isolate redo replays the stacking')
      expectEq(ctx.selected(), [cutout.id], 'isolate redo reselects the cut-out')
      stack.undo()

      const loosePatch = createEmptySprite(8, 8, transform)
      frameId = addFrame()
      commitPreparedCommand(createRemoveWithinMaskCommand(loosePatch, frameId, null))
      expectEq(
        order(),
        [below!, src!, above!, loosePatch.id],
        'remove without a source: the patch on top, the frame consumed',
      )
      expectEq(ctx.selected(), [loosePatch.id], 'remove: the patch is selected')
      stack.undo()
      expectEq(order(), [below!, src!, above!], 'remove undo removes the patch')
      expectEq(ctx.selected(), [], 'remove undo without a source clears the selection')
      stack.redo()
      expectEq(order(), [below!, src!, above!, loosePatch.id], 'remove redo replays it')
      stack.undo()
    })

    await assert('delete applies its remove policy centrally', () => {
      const [da, , dc] = ctx.fresh(3)
      session.replaceSelection([da!, dc!])
      commitPreparedCommand(createDeleteSpritesCommand([da!]))
      expectEq(ctx.selected(), [dc!], 'exec removed exactly the deleted id')
      stack.undo()
      expectEq(ctx.selected(), [dc!], 'undo preserves the selection')
    })

    await assert('delete selects the next sprite when it empties the selection', () => {
      const [bottom, middle, top] = ctx.fresh(3)
      const remove = (...ids: SpriteId[]): void => {
        commitPreparedCommand(createDeleteSpritesCommand(ids))
      }
      session.replaceSelection([middle!])
      remove(middle!)
      expectEq(ctx.selected(), [bottom!], 'the next row down is selected')
      stack.undo()
      session.replaceSelection([middle!])
      stack.redo()
      expectEq(ctx.selected(), [bottom!], 'redo selects it again')
      remove(bottom!)
      expectEq(ctx.selected(), [top!], 'the bottom row falls back to the one above')
      remove(top!)
      expectEq(ctx.selected(), [], 'the last sprite leaves nothing selected')

      const [low, mid, high] = ctx.fresh(3)
      session.replaceSelection([low!, high!])
      remove(low!, high!)
      expectEq(ctx.selected(), [mid!], 'a multi-delete lands on the survivor')

      const [, other] = ctx.fresh(3)
      session.clearSelection()
      remove(other!)
      expectEq(ctx.selected(), [], 'deleting an unselected sprite selects nothing')
    })

    await assert('duplicate applies its replace policies centrally', () => {
      const [ua] = ctx.fresh(1)
      session.replaceSelection([ua!])
      commitPreparedCommand(createDuplicateSpritesCommand([ua!]))
      const selected = ctx.selected()
      expectEq(selected.length, 1, 'exec selected exactly one sprite')
      expectEq(selected[0] !== ua!, true, 'exec selection is the copy id')
      stack.undo()
      expectEq(ctx.selected(), [ua!], 'undo restored the source selection')
    })

    await assert('deleteGroup applies its remove policy centrally', () => {
      const [ga, gb, gc] = ctx.fresh(3)
      const ggid = doc.createGroups([ga!, gb!])
      session.replaceSelection([ga!, gb!, gc!])
      commitPreparedCommand(createDeleteGroupCommand(ggid))
      expectEq(ctx.selected(), [gc!], 'exec removed the member ids')
      stack.undo()
      expectEq(ctx.selected(), [gc!], 'undo preserves the selection')
    })

    await assert('empty-sprite command selects the new sprite, undo preserves', () => {
      ctx.fresh(1)
      const newSprite = createEmptySprite(8, 8, identityTransform())
      stack.push(createEmptySpriteCommand(newSprite))
      expectEq(ctx.selected(), [newSprite.id], 'exec selected the new sprite')
      stack.undo()
      expectEq(ctx.selected(), [newSprite.id], 'undo preserves the selection')
    })

    await assert('transform and createGroup preserve the selection', () => {
      const [ta, tb] = ctx.fresh(2)
      session.replaceSelection([ta!])
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: ta!, before: identityTransform(), after: transformAt(9) },
        ]),
      )
      expectEq(ctx.selected(), [ta!], 'transform exec preserves the selection')
      stack.undo()
      expectEq(ctx.selected(), [ta!], 'transform undo preserves the selection')
      commitPreparedCommand(createCreateGroupCommand([ta!, tb!]))
      expectEq(ctx.selected(), [ta!], 'createGroup exec preserves the selection')
    })
  } finally {
    ctx.restore()
  }
}

// ---------------------------------------------------------------------------
// Paint + transform execute→undo→redo equivalence
// ---------------------------------------------------------------------------

async function runPaintTransformEquivalenceChecks(
  assert: (name: string, fn: () => void | Promise<void>) => Promise<void>,
): Promise<void> {
  const ctx = makeContext()
  const { doc, stack, session } = ctx

  try {
    await assert('transform command round-trips exec → undo → redo', () => {
      const [id] = ctx.fresh(1)
      commitPreparedCommand(
        createTransformSpritesCommand([
          { spriteId: id!, before: identityTransform(), after: transformAt(7) },
        ]),
      )
      expectEq(doc.sprites.value[0]!.transform.x, 7, 'exec applied')
      stack.undo()
      expectEq(doc.sprites.value[0]!.transform.x, 0, 'undo restored')
      stack.redo()
      expectEq(doc.sprites.value[0]!.transform.x, 7, 'redo replayed')
      expectEq(stack.stack.value.undoable.at(-1)?.kind, 'transformSprites', 'command shape intact')
    })

    await assert('paint stroke: detached after raster, exec → undo → redo byte equivalence', () => {
      // A standalone stage: the engine only needs the sprite's group node
      // findable by `.sprite-<id>` on a world layer. The live document
      // raster must remain untouched until the command is pushed.
      const container = document.createElement('div')
      document.body.appendChild(container)
      const stage = new Konva.Stage({ container, width: 64, height: 64 })
      const worldLayer = new Konva.Layer()
      stage.add(worldLayer)

      try {
        const sprite = makeSprite('cmdstack-eq-brush', 64)
        doc.sprites.value.length = 0
        doc.addSprite(sprite)
        worldLayer.add(new Konva.Group({ name: `sprite-${sprite.id}` }))

        const settings: BrushSettings = { sizeRatio: 0.5, hardness: 1, opacity: 0.6 }
        const engine = useBrushEngine()

        // Sprite-content stroke.
        const contentBefore = cloneRasterSurface(sprite.content)
        const liveSurface = sprite.content
        session.replaceSelection([sprite.id])

        const began = engine.beginStroke(
          { kind: 'sprite-content', spriteId: sprite.id, mode: 'paint' },
          settings,
          { x: 32, y: 32 },
          stage,
        )
        expectEq(began, true, 'content stroke began')
        const cmd = engine.endStroke()
        expectEq(cmd !== null, true, 'content stroke produced a command')
        expectEq(cmd?.kind, 'paintStroke', 'command kind')
        expectEq(cmd?.layer, 'content', 'command layer')
        // Nothing wrote before the push: the live raster is still the
        // same object with its pre-stroke bytes, and the funnel never ran.
        expectEq(sprite.content === liveSurface, true, 'live surface object untouched pre-push')
        expectBytesEqual(sprite.content, contentBefore, 'live content bytes untouched pre-push')

        stack.push(cmd!)
        expectEq(sprite.content === cmd!.after, true, 'exec swapped in the after snapshot')
        expectBytesDiffer(sprite.content, contentBefore, 'exec painted the stroke')
        expectBytesEqual(sprite.composite, sprite.content, 'funnel recomposited the composite')

        stack.undo()
        expectEq(sprite.content === cmd!.before, true, 'undo swapped in the before snapshot')
        expectBytesEqual(sprite.content, contentBefore, 'undo restored the pre-stroke bytes')
        expectBytesEqual(sprite.composite, contentBefore, 'undo recomposited the composite')

        stack.redo()
        expectEq(sprite.content === cmd!.after, true, 'redo replayed the after snapshot')
        expectBytesEqual(sprite.content, cmd!.after, 'redo bytes equal exec bytes')
        expectEq(ctx.selected(), [sprite.id], 'paint stroke preserves the selection')

        // Sprite-alpha reveal stroke — same engine path, mask layer, on
        // its own sprite with a semi-transparent mask so the reveal
        // actually changes bytes.
        const maskSprite = makeSprite('cmdstack-eq-brush-mask', 64)
        doc.addSprite(maskSprite)
        worldLayer.add(new Konva.Group({ name: `sprite-${maskSprite.id}` }))
        maskSprite.mask = alphaSurface(64, 128)
        const maskBefore = cloneRasterSurface(maskSprite.mask)
        const beganMask = engine.beginStroke(
          { kind: 'sprite-alpha', spriteId: maskSprite.id, mode: 'reveal' },
          settings,
          { x: 32, y: 32 },
          stage,
        )
        expectEq(beganMask, true, 'mask stroke began')
        const maskCmd = engine.endStroke()
        expectEq(maskCmd !== null, true, 'mask stroke produced a command')
        expectEq(maskCmd?.layer, 'mask', 'mask command layer')
        expectBytesEqual(maskSprite.mask, maskBefore, 'live mask bytes untouched pre-push')

        stack.push(maskCmd!)
        expectBytesDiffer(maskSprite.mask, maskBefore, 'exec revealed into the mask')
        stack.undo()
        expectBytesEqual(maskSprite.mask, maskBefore, 'undo restored the mask bytes')
        stack.redo()
        expectBytesEqual(maskSprite.mask, maskCmd!.after, 'redo replayed the mask bytes')
      } finally {
        stage.destroy()
        container.remove()
      }
    })
  } finally {
    ctx.restore()
  }
}
