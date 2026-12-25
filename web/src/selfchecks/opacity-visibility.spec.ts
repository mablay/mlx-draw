// src/selfchecks/opacity-visibility.spec.ts
//
// Self-check for the ordinary appearance edits — the undoable sprite
// opacity, sprite effect, sprite visibility, and group visibility commands
// — and the application-owned slider draft sessions:
//
// - the factories: one shared clamp, no-op skipping (nothing to change
//   builds nothing → no history entry), exec→undo→redo equivalence,
//   preserved selection;
// - the draft session: pointer-down capture, `input` previews without
//   history, pointer-up commits exactly one command, a no-op gesture
//   commits nothing, the keyboard path (implicit draft on first input,
//   `change` commits), pointer-cancel restoring the before value with no
//   history, redo-branch invalidation on commit, and one gesture over a
//   multi-sprite target set (an effect slider on a selected row) committing
//   one command with per-sprite before values.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CanvasSprite, GroupId, RasterSurface, SpriteId } from '@/types/canvas'
import { identityTransform } from '@/canvas/geometry'
import { createRasterSurface } from '@/canvas/raster'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import {
  createSetGroupVisibilityCommand,
  createSetSpriteEffectCommand,
  createSetSpriteOpacityCommand,
  createToggleSpriteVisibilityCommand,
} from '@/composables/useAppearanceCommands'
import {
  type AppearanceDraftRef,
  cancelAppearanceDraft,
  useAppearanceDraft,
} from '@/composables/useAppearanceDraft'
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

function makeSurface(width: number, height: number): RasterSurface {
  return createRasterSurface(width, height)
}

function makeSprite(id: string): CanvasSprite {
  return {
    id: id as SpriteId,
    name: null,
    content: makeSurface(16, 16),
    mask: makeSurface(16, 16),
    composite: makeSurface(16, 16),
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

/** Snapshot/restore context: the spec mutates the real stores and always
 *  puts them back exactly (plus aborts any lingering slider draft). */
interface SpecContext {
  doc: ReturnType<typeof useDocumentStore>
  stack: ReturnType<typeof useCommandStack>
  session: ReturnType<typeof useSessionState>
  restore(): void
  fresh(count: number): SpriteId[]
}

function makeContext(): SpecContext {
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

  return {
    doc,
    stack,
    session,
    restore() {
      cancelAppearanceDraft()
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
      cancelAppearanceDraft()
      doc.sprites.value.length = 0
      doc.groups.value.length = 0
      const created: SpriteId[] = []
      for (let i = 0; i < count; i++) {
        const sprite = makeSprite(`opvis-spec-${Math.random().toString(36).slice(2, 8)}`)
        doc.addSprite(sprite)
        created.push(sprite.id)
      }
      session.clearSelection()
      return created
    },
  }
}

function spriteOf(ctx: SpecContext, id: SpriteId): CanvasSprite {
  const sprite = ctx.doc.sprites.value.find((o) => o.id === id)
  if (!sprite) throw new Error(`fixture sprite ${String(id)} missing`)
  return sprite
}

/** The opacity slider of the given sprites. */
function op(...spriteIds: SpriteId[]): AppearanceDraftRef {
  return { property: 'opacity', spriteIds }
}

function groupOf(ctx: SpecContext, id: GroupId): { id: GroupId; visible: boolean } {
  const group = ctx.doc.groups.value.find((o) => o.id === id)
  if (!group) throw new Error(`fixture group ${String(id)} missing`)
  return group
}

export async function runOpacityVisibilitySelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const draft = useAppearanceDraft()

  // -- sprite opacity command ---------------------------------------------

  {
    const ctx = makeContext()
    const { stack } = ctx
    try {
      await assert('setSpriteOpacity: clamp, no-op skip, unknown ids skipped', () => {
        const [a, b] = ctx.fresh(3)
        const command = createSetSpriteOpacityCommand([
          { spriteId: a!, before: 1, after: 2 }, // clamps to 1 → no-op
          { spriteId: b!, before: 0.5, after: -3 }, // clamps to 0
          { spriteId: 'opvis-missing' as SpriteId, before: 0, after: 0.9 }, // unknown
        ])
        expectEq(command !== null, true, 'a real change builds a command')
        expectEq(command?.spriteIds, [b!], 'clamped no-op and unknown id skipped')
        expectEq(command?.opacityBefore, [0.5], 'before captured per sprite')
        expectEq(command?.opacityAfter, [0], 'after clamped into 0..1')
        expectEq(
          createSetSpriteOpacityCommand([{ spriteId: a!, before: 0.5, after: 0.5 }]),
          null,
          'an all-no-op update builds nothing',
        )
        expectEq(
          createSetSpriteOpacityCommand([
            { spriteId: 'opvis-missing' as SpriteId, before: 0, after: 1 },
          ]),
          null,
          'unknown ids only build nothing',
        )
      })

      await assert(
        'sprite opacity command round-trips exec → undo → redo, selection preserved',
        () => {
          const [a, b] = ctx.fresh(2)
          const session = ctx.session
          session.replaceSelection([b!])
          const command = createSetSpriteOpacityCommand([
            { spriteId: a!, before: spriteOf(ctx, a!).opacity, after: 0.25 },
          ])!
          stack.push(command)
          expectEq(spriteOf(ctx, a!).opacity, 0.25, 'exec applied')
          expectEq(ctx.session.selectedSpriteIds.value.has(b!), true, 'selection preserved')
          stack.undo()
          expectEq(spriteOf(ctx, a!).opacity, 1, 'undo restored')
          stack.redo()
          expectEq(spriteOf(ctx, a!).opacity, 0.25, 'redo replayed')
          expectEq(stack.stack.value.undoable.at(-1)?.kind, 'setSpriteOpacity', 'command kind')
        },
      )
    } finally {
      ctx.restore()
    }
  }

  // -- visibility command ---------------------------------------------------

  {
    const ctx = makeContext()
    const { doc, stack } = ctx
    try {
      await assert('visibility command: uniform target, sprites already at it excluded', () => {
        const [a, b, c] = ctx.fresh(3)
        doc.setVisible(b!, false) // already at the target
        const command = createToggleSpriteVisibilityCommand([a!, b!, c!], false)!
        expectEq(command?.spriteIds, [a!, c!], 'sprites already hidden are excluded')
        expectEq(command?.visibilityBefore, [true, true], 'before captured per sprite')
        expectEq(command?.visibilityAfter, [false, false], 'uniform after')
        stack.push(command)
        expectEq(
          [a!, b!, c!].map((id) => spriteOf(ctx, id).visible),
          [false, false, false],
          'exec applied the target to the whole set',
        )
        stack.undo()
        expectEq(
          [a!, b!, c!].map((id) => spriteOf(ctx, id).visible),
          [true, false, true],
          'undo restored each sprite individually',
        )
        stack.redo()
        expectEq(
          [a!, b!, c!].map((id) => spriteOf(ctx, id).visible),
          [false, false, false],
          'redo replayed',
        )
        expectEq(
          createToggleSpriteVisibilityCommand([a!, b!, c!], false),
          null,
          'everything already at the target builds nothing',
        )
        expectEq(
          createToggleSpriteVisibilityCommand(['opvis-missing' as SpriteId], true),
          null,
          'unknown ids only build nothing',
        )
      })
    } finally {
      ctx.restore()
    }
  }

  // -- sprite effect command ---------------------------------------------------

  {
    const ctx = makeContext()
    const { stack } = ctx
    try {
      await assert('setSpriteEffect: clamp into range, no-op skip, round-trip', () => {
        const [a, b] = ctx.fresh(3)
        const command = createSetSpriteEffectCommand('blur', [
          { spriteId: a!, before: 0, after: -4 }, // clamps to 0 → no-op
          { spriteId: b!, before: 0, after: 500 }, // clamps to 64
          { spriteId: 'opvis-missing' as SpriteId, before: 0, after: 3 }, // unknown
        ])!
        expectEq(command.spriteIds, [b!], 'clamped no-op and unknown id skipped')
        expectEq(command.effectAfter, [64], 'after clamped into the blur range')
        expectEq(
          createSetSpriteEffectCommand('exposure', [{ spriteId: a!, before: 0, after: 0 }]),
          null,
          'an all-no-op update builds nothing',
        )
        stack.push(command)
        expectEq(spriteOf(ctx, b!).effects.blur, 64, 'exec applied')
        expectEq(spriteOf(ctx, b!).effects.exposure, 0, 'other effects untouched')
        stack.undo()
        expectEq(spriteOf(ctx, b!).effects.blur, 0, 'undo restored')
        stack.redo()
        expectEq(spriteOf(ctx, b!).effects.blur, 64, 'redo replayed')
        expectEq(stack.stack.value.undoable.at(-1)?.kind, 'setSpriteEffect', 'command kind')
      })
    } finally {
      ctx.restore()
    }
  }

  // -- group visibility command ------------------------------------------------

  {
    const ctx = makeContext()
    const { doc, stack } = ctx
    try {
      await assert(
        'group visibility command skips no-ops, round-trips; member flags untouched',
        () => {
          const [a, b] = ctx.fresh(3)
          const gid = doc.createGroups([a!, b!])
          doc.setVisible(b!, false) // an individually hidden member
          expectEq(createSetGroupVisibilityCommand(gid, true), null, 'no-op builds nothing')
          expectEq(
            createSetGroupVisibilityCommand('opvis-missing' as GroupId, false),
            null,
            'unknown group builds nothing',
          )
          stack.push(createSetGroupVisibilityCommand(gid, false)!)
          expectEq(groupOf(ctx, gid).visible, false, 'exec hid the group')
          expectEq(
            [spriteOf(ctx, a!).visible, spriteOf(ctx, b!).visible],
            [true, false],
            'member flags untouched',
          )
          stack.undo()
          expectEq(groupOf(ctx, gid).visible, true, 'undo showed the group again')
          expectEq(spriteOf(ctx, b!).visible, false, 'individually hidden member stays hidden')
          stack.redo()
          expectEq(groupOf(ctx, gid).visible, false, 'redo replayed')
          expectEq(stack.stack.value.undoable.at(-1)?.kind, 'setGroupVisibility', 'command kind')
        },
      )
    } finally {
      ctx.restore()
    }
  }

  // -- slider draft sessions ---------------------------------------------------

  {
    const ctx = makeContext()
    const { doc, stack } = ctx
    try {
      await assert(
        'keyboard draft: implicit begin on input, change commits exactly one command',
        () => {
          const [a] = ctx.fresh(2)
          const undoableBefore = stack.stack.value.undoable.length
          draft.preview(op(a!), 0.6) // first input, no pointer-down
          expectEq(spriteOf(ctx, a!).opacity, 0.6, 'preview wrote the draft transition')
          expectEq(stack.stack.value.undoable.length, undoableBefore, 'preview added no history')
          draft.preview(op(a!), 0.3)
          expectEq(spriteOf(ctx, a!).opacity, 0.3, 'second preview updated the draft')
          expectEq(stack.stack.value.undoable.length, undoableBefore, 'still no history')
          draft.commit(op(a!), 0.3) // the change event
          expectEq(
            stack.stack.value.undoable.length,
            undoableBefore + 1,
            'change committed exactly one command',
          )
          expectEq(spriteOf(ctx, a!).opacity, 0.3, 'commit kept the value')
          expectEq(stack.stack.value.undoable.at(-1)?.kind, 'setSpriteOpacity', 'command kind')
          stack.undo()
          expectEq(spriteOf(ctx, a!).opacity, 1, 'undo restores the pre-gesture value')
          expectEq(draft.active.value, false, 'draft cleared after commit')
        },
      )

      await assert(
        'pointer draft: capture, preview, pointerup commits once, late change no-op',
        () => {
          const [a, b] = ctx.fresh(2)
          ctx.session.replaceSelection([b!])
          const undoableBefore = stack.stack.value.undoable.length
          draft.begin(op(a!)) // pointer-down captures the draft value
          expectEq(draft.active.value, true, 'a gesture is in progress')
          draft.preview(op(a!), 0.7)
          draft.preview(op(a!), 0.9)
          expectEq(spriteOf(ctx, a!).opacity, 0.9, 'preview applied')
          expectEq(stack.stack.value.undoable.length, undoableBefore, 'no history mid-gesture')
          window.dispatchEvent(new PointerEvent('pointerup'))
          expectEq(
            stack.stack.value.undoable.length,
            undoableBefore + 1,
            'pointerup committed one command',
          )
          expectEq(spriteOf(ctx, a!).opacity, 0.9, 'commit kept the final value')
          expectEq(draft.active.value, false, 'draft cleared')
          expectEq(ctx.session.selectedSpriteIds.value.has(b!), true, 'selection preserved')
          // The slider's late change event after the pointer commit is the
          // immediate path: store value already equals the event value.
          draft.commit(op(a!), 0.9)
          expectEq(
            stack.stack.value.undoable.length,
            undoableBefore + 1,
            'late change pushed nothing',
          )
        },
      )

      await assert('a pointer-down without a value change commits nothing', () => {
        const [a] = ctx.fresh(1)
        const undoableBefore = stack.stack.value.undoable.length
        draft.begin(op(a!))
        window.dispatchEvent(new PointerEvent('pointerup'))
        expectEq(stack.stack.value.undoable.length, undoableBefore, 'no-op gesture pushed nothing')
        expectEq(spriteOf(ctx, a!).opacity, 1, 'value untouched')
      })

      await assert('pointercancel restores the before value with no history', () => {
        const [a] = ctx.fresh(1)
        const undoableBefore = stack.stack.value.undoable.length
        draft.begin(op(a!))
        draft.preview(op(a!), 0.2)
        expectEq(spriteOf(ctx, a!).opacity, 0.2, 'preview applied mid-gesture')
        window.dispatchEvent(new PointerEvent('pointercancel'))
        expectEq(spriteOf(ctx, a!).opacity, 1, 'before restored')
        expectEq(stack.stack.value.undoable.length, undoableBefore, 'no history entry')
        expectEq(draft.active.value, false, 'draft cleared')
      })

      await assert('clamped previews stay in range and still commit one command', () => {
        const [a] = ctx.fresh(1)
        const undoableBefore = stack.stack.value.undoable.length
        draft.begin(op(a!))
        draft.preview(op(a!), 5)
        expectEq(spriteOf(ctx, a!).opacity, 1, 'preview clamped to 1')
        window.dispatchEvent(new PointerEvent('pointerup'))
        expectEq(stack.stack.value.undoable.length, undoableBefore, 'clamped no-op: no command')
        draft.begin(op(a!))
        draft.preview(op(a!), -1)
        expectEq(spriteOf(ctx, a!).opacity, 0, 'preview clamped to 0')
        window.dispatchEvent(new PointerEvent('pointerup'))
        expectEq(
          stack.stack.value.undoable.length,
          undoableBefore + 1,
          'real clamped change committed',
        )
      })

      await assert('a slider commit invalidates the redo branch', () => {
        const [a] = ctx.fresh(1)
        stack.push(createSetSpriteOpacityCommand([{ spriteId: a!, before: 1, after: 0.5 }])!)
        stack.undo()
        expectEq(stack.stack.value.redoable.length, 1, 'redo branch populated')
        draft.begin(op(a!))
        draft.preview(op(a!), 0.8)
        window.dispatchEvent(new PointerEvent('pointerup'))
        expectEq(stack.stack.value.redoable.length, 0, 'commit cleared the redo branch')
        expectEq(spriteOf(ctx, a!).opacity, 0.8, 'committed value applied')
      })

      await assert('one effect gesture over a selection commits one command', () => {
        const [a, b, c] = ctx.fresh(3)
        doc.setEffect(b!, 'saturation', 0.5)
        const targets: AppearanceDraftRef = { property: 'saturation', spriteIds: [a!, b!] }
        const undoableBefore = stack.stack.value.undoable.length
        draft.begin(targets)
        draft.preview(targets, 1.6)
        expectEq(
          [a!, b!, c!].map((id) => spriteOf(ctx, id).effects.saturation),
          [1.6, 1.6, 1],
          'preview wrote every target, nothing else',
        )
        expectEq(stack.stack.value.undoable.length, undoableBefore, 'no history mid-gesture')
        window.dispatchEvent(new PointerEvent('pointerup'))
        expectEq(stack.stack.value.undoable.length, undoableBefore + 1, 'one command')
        expectEq(stack.stack.value.undoable.at(-1)?.kind, 'setSpriteEffect', 'command kind')
        stack.undo()
        expectEq(
          [a!, b!].map((id) => spriteOf(ctx, id).effects.saturation),
          [1, 0.5],
          'undo restores each sprite to its own before value',
        )
      })

      await assert('cancel restores every target of a multi-sprite gesture', () => {
        const [a, b] = ctx.fresh(2)
        doc.setEffect(a!, 'exposure', -1)
        const targets: AppearanceDraftRef = { property: 'exposure', spriteIds: [a!, b!] }
        const undoableBefore = stack.stack.value.undoable.length
        draft.begin(targets)
        draft.preview(targets, 2)
        cancelAppearanceDraft()
        expectEq(
          [a!, b!].map((id) => spriteOf(ctx, id).effects.exposure),
          [-1, 0],
          'before values restored',
        )
        expectEq(stack.stack.value.undoable.length, undoableBefore, 'no history entry')
        expectEq(draft.active.value, false, 'draft cleared')
      })

      await assert('a one-shot commit (reset) over a selection is one command', () => {
        const [a, b] = ctx.fresh(2)
        doc.setEffect(a!, 'blur', 4)
        doc.setEffect(b!, 'blur', 8)
        const undoableBefore = stack.stack.value.undoable.length
        draft.commit({ property: 'blur', spriteIds: [a!, b!] }, 0)
        expectEq(stack.stack.value.undoable.length, undoableBefore + 1, 'one command')
        expectEq(
          [a!, b!].map((id) => spriteOf(ctx, id).effects.blur),
          [0, 0],
          'both reset',
        )
        stack.undo()
        expectEq(
          [a!, b!].map((id) => spriteOf(ctx, id).effects.blur),
          [4, 8],
          'undo restores both',
        )
      })
    } finally {
      ctx.restore()
    }
  }

  logResults('opacity-visibility', results)
  return results
}
