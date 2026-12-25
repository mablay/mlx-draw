// src/selfchecks/groups.spec.ts
//
// Dev-only self-check for the group (contiguous z-block) feature.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real document + command stack stores and
// snapshot-and-restores everything it touches (sprite list, groups,
// selection, undo/redo stacks). Asserts: the contiguity invariant holds
// through every store op, each op's state effect (createGroups splice at
// the topmost member's position, dissolve, move-into-block, whole-block
// reorder, ungroup, plain ops, delete maintenance), and exec/undo/redo
// round-trips for the group commands plus the group-aware deleteSprites
// undo. Also covers the within-block slot move (the panel's own-header
// drop placement) membership sync and the reorderSprites nudge commands
// (member / whole-block / mixed / clamped),
// and a project encode/decode after a within-group reorder.

import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import type { CanvasSpriteGroup } from '@/types/canvas'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { createDeleteSpritesCommand } from '@/composables/useDeleteSpritesCommand'
import {
  createCreateGroupCommand,
  createDeleteGroupCommand,
  createMoveSpritesBetweenGroupsCommand,
  createReorderGroupCommand,
} from '@/composables/useGroupCommands'
import { commitPreparedCommand } from '@/application/commit'
import { groupInvariantViolations } from '@/application/invariants'
import {
  moveSpriteToSlot,
  nudgeSelectedZOrder,
  createReorderSpritesCommand,
} from '@/composables/useReorderSpritesCommand'
import { decode, encodeDocument } from '@/project/codec'
import { fromSerialized } from '@/project/fromSerialized'
import { useSessionState } from '@/composables/useSessionState'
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

let fixtureCounter = 0
/** The current fixture's sprites by their creation ordinal (0-based). */
let fixtureSprites: SpriteId[] = []

function makeFixtureSprite(ordinal: number): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(16, 16)
  triplet.content.ctx.fillStyle = '#777777'
  triplet.content.ctx.fillRect(0, 0, 16, 16)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  fixtureCounter++
  return {
    id: `groups-spec-${fixtureCounter}` as SpriteId,
    name: String(ordinal + 1),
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

/**
 * The contiguity invariant, checked against the live document through the
 * shared read-only inspector (src/application/invariants.ts — the same
 * predicate the agent bridge's snapshots report): every group's
 * `spriteIds` are exactly the ids of one contiguous array range in
 * ascending order, every id exists, and no sprite belongs to two groups.
 */
function invariantError(): string | null {
  const doc = useDocumentStore()
  const violations = groupInvariantViolations(doc.document.value)
  return violations.length > 0 ? violations.join('; ') : null
}

function mustBeInvariantClean(): void {
  const error = invariantError()
  if (error) throw new Error(`invariant violated: ${error}`)
}

export async function runGroupsSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot: CanvasSpriteGroup[] = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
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
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
  }

  /** Reset to n fresh loose sprites; returns their ids in array order. */
  function fresh(count: number): SpriteId[] {
    const list = doc.sprites.value
    list.length = 0
    doc.groups.value.length = 0
    fixtureSprites = []
    const created: SpriteId[] = []
    for (let i = 0; i < count; i++) {
      const sprite = makeFixtureSprite(i)
      list.push(sprite)
      fixtureSprites.push(sprite.id)
      created.push(sprite.id)
    }
    session.clearSelection()
    return created
  }

  /** Fixture sprite names in array order (each fixture sprite is named by
   *  its 1-based creation ordinal, so expectations read like the setup). */
  const order = (): string[] => doc.sprites.value.map((sprite) => sprite.name ?? String(sprite.id))

  const groupsState = (): unknown =>
    doc.groups.value.map((group) => ({
      name: group.name,
      spriteIds: group.spriteIds.map((id) => nameOf(id)),
      visible: group.visible,
    }))

  function nameOf(id: SpriteId): string {
    const sprite = doc.sprites.value.find((o) => o.id === id)
    return sprite?.name ?? String(id)
  }

  const stateOf = (gid: GroupIdLike): unknown => {
    const group = doc.groups.value.find((g) => String(g.id) === String(gid))
    if (!group) return 'missing'
    return { name: group.name, spriteIds: group.spriteIds.map(nameOf), visible: group.visible }
  }
  type GroupIdLike = string | { id: unknown } | undefined | null

  try {
    // -- createGroups -------------------------------------------------------

    await assert(
      'createGroups splices non-contiguous members into one block at the topmost member position',
      () => {
        const [a, , , d] = fresh(6)
        const gid = doc.createGroups([a!, d!])
        expectEq(
          order(),
          ['2', '3', '1', '4', '5', '6'],
          'block lands where the topmost member was',
        )
        expectEq(
          stateOf(gid),
          { name: 'Group 1', spriteIds: [nameOf(a!), nameOf(d!)], visible: true },
          'membership in array order',
        )
        expectEq(String(doc.findGroupOf(a!)?.id ?? ''), String(gid), 'findGroupOf resolves members')
        expectEq(doc.findGroupOf(a!)?.visible, true, 'a new group is visible')
        mustBeInvariantClean()
      },
    )

    await assert('createGroups keeps already-contiguous members in place', () => {
      const [, b, c] = fresh(4)
      doc.createGroups([b!, c!])
      expectEq(order(), ['1', '2', '3', '4'], 'contiguous members unmoved')
      mustBeInvariantClean()
    })

    // -- dissolveGroup / removeFromGroups ------------------------------------

    await assert('dissolveGroup removes the record and leaves members in place', () => {
      const [, b, c] = fresh(4)
      const gid = doc.createGroups([b!, c!])
      doc.dissolveGroup(gid)
      expectEq(order(), ['1', '2', '3', '4'], 'members unmoved')
      expectEq(doc.groups.value.length, 0, 'record gone')
      doc.dissolveGroup(gid)
      expectEq(doc.groups.value.length, 0, 'dissolving an unknown id is a no-op')
      mustBeInvariantClean()
    })

    await assert('removeFromGroups drops members in place; an emptied group disappears', () => {
      const [, b, c] = fresh(5)
      const gid = doc.createGroups([b!, c!])
      doc.removeFromGroups([c!])
      expectEq(order(), ['1', '2', '3', '4', '5'], 'member unmoved')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: [nameOf(b!)], visible: true },
        'group keeps the rest',
      )
      doc.removeFromGroups([b!])
      expectEq(doc.groups.value.length, 0, 'last member leaving removes the group')
      mustBeInvariantClean()
    })

    // -- insertSpriteAbove ----------------------------------------------------

    await assert('insertSpriteAbove extends a grouped source block (descendant placement)', () => {
      const [, b, c] = fresh(5)
      const gid = doc.createGroups([b!, c!])
      const copy = makeFixtureSprite(98)
      copy.name = '98'
      doc.insertSpriteAbove(c!, copy)
      expectEq(order(), ['1', '2', '3', '98', '4', '5'], 'descendant sits above its source')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: ['2', '3', '98'], visible: true },
        'block extended with the descendant',
      )
      mustBeInvariantClean()
    })

    // -- ungroupSprites ---------------------------------------------------------

    await assert(
      'ungroupSprites keeps edge members in place and relocates a middle member to the nearer edge',
      () => {
        // Block ['1','2','3','4']; ungroup the bottom member ('2') — it sits
        // strictly between the remaining members, distances are 1 below vs
        // 2 above → relocated below the block.
        const [a, b, c, d] = fresh(5)
        const gid = doc.createGroups([a!, b!, c!, d!])
        doc.ungroupSprites([b!])
        expectEq(order(), ['2', '1', '3', '4', '5'], 'middle member relocated below the block')
        expectEq(
          stateOf(gid),
          { name: 'Group 1', spriteIds: ['1', '3', '4'], visible: true },
          'remaining membership stays in z-order',
        )
        mustBeInvariantClean()
        // Ungroup the middle member ('3'): distances are 1 below vs 1 above
        // → tie goes above the block.
        doc.ungroupSprites([c!])
        expectEq(order(), ['2', '1', '4', '3', '5'], 'middle member relocated above the block')
        expectEq(
          stateOf(gid),
          { name: 'Group 1', spriteIds: ['1', '4'], visible: true },
          'remaining membership stays contiguous',
        )
        mustBeInvariantClean()
        // Bottom-edge member ('1') ungroups in place; the group keeps '4'.
        doc.ungroupSprites([a!])
        expectEq(order(), ['2', '1', '4', '3', '5'], 'edge member stays in place')
        expectEq(
          stateOf(gid),
          { name: 'Group 1', spriteIds: ['4'], visible: true },
          'single-member group remains',
        )
        mustBeInvariantClean()
      },
    )

    // -- moveSpritesToGroup ---------------------------------------------------

    await assert('moveSpritesToGroup splices into the target block at the drop position', () => {
      const [, b] = fresh(6)
      const g1 = doc.createGroups([freshRef(1), freshRef(4)])
      const g2 = doc.createGroups([freshRef(5)])
      // Loose sprite 2 dropped onto sprite 6's row (topmost of g2's block).
      doc.moveSpritesToGroup([b!], g2, 5)
      expectEq(order(), ['1', '3', '4', '5', '2', '6'], 'sprite 2 inserted before sprite 6')
      expectEq(
        stateOf(g1),
        { name: 'Group 1', spriteIds: [nameOf(freshRef(4))], visible: true },
        'g1 keeps only its remaining member',
      )
      expectEq(
        stateOf(g2),
        { name: 'Group 2', spriteIds: [nameOf(b!), nameOf(freshRef(5))], visible: true },
        'g2 membership spans the grown block',
      )
      mustBeInvariantClean()
    })

    await assert('moveSpritesToGroup clamps the insertion into the block range', () => {
      fresh(6)
      const gid = doc.createGroups([freshRef(1), freshRef(4)])
      // Drop sprite 3 past the block end: the insertion clamps into the block.
      doc.moveSpritesToGroup([freshRef(2)], gid, 5)
      expectEq(order(), ['1', '4', '2', '5', '3', '6'], 'sprite 3 landed at the block end')
      expectEq(
        stateOf(gid),
        {
          name: 'Group 1',
          spriteIds: [nameOf(freshRef(1)), nameOf(freshRef(4)), nameOf(freshRef(2))],
          visible: true,
        },
        'membership spans the grown block',
      )
      mustBeInvariantClean()
    })

    // -- reorderGroup ---------------------------------------------------------

    await assert(
      'reorderGroup moves the whole block as a unit and leaves other blocks intact',
      () => {
        fresh(6)
        const g1 = doc.createGroups([freshRef(1), freshRef(2)])
        const g2 = doc.createGroups([freshRef(4), freshRef(5)])
        doc.reorderGroup(g1, 4)
        expectEq(order(), ['1', '4', '2', '3', '5', '6'], 'block lands below the drop row')
        expectEq(
          stateOf(g1),
          { name: 'Group 1', spriteIds: [nameOf(freshRef(1)), nameOf(freshRef(2))], visible: true },
          'g1 membership unchanged',
        )
        expectEq(
          stateOf(g2),
          { name: 'Group 2', spriteIds: [nameOf(freshRef(4)), nameOf(freshRef(5))], visible: true },
          'g2 membership unchanged',
        )
        mustBeInvariantClean()

        doc.reorderGroup(g1, 4)
        expectEq(order(), ['1', '4', '2', '3', '5', '6'], 'target inside the block is a no-op')
        mustBeInvariantClean()
      },
    )

    // -- plain ops ------------------------------------------------------------

    await assert('renameGroup and setGroupVisible are plain state ops', () => {
      const [, b, c] = fresh(4)
      const gid = doc.createGroups([b!, c!])
      doc.renameGroup(gid, 'Trees')
      doc.setGroupVisible(gid, false)
      expectEq(
        stateOf(gid),
        { name: 'Trees', spriteIds: [nameOf(b!), nameOf(c!)], visible: false },
        'renamed and hidden',
      )
      expectEq(
        doc.sprites.value.filter((o) => o.id === b || o.id === c).map((o) => o.visible),
        [true, true],
        'member flags untouched',
      )
      mustBeInvariantClean()
    })

    // -- delete maintenance ----------------------------------------------------

    await assert('removeSprite drops membership; the last member dissolves the group', () => {
      const [, b, c] = fresh(4)
      doc.createGroups([b!, c!])
      doc.removeSprite(c!)
      expectEq(
        groupsState(),
        [{ name: 'Group 1', spriteIds: [nameOf(b!)], visible: true }],
        'group survives with the remaining member',
      )
      doc.removeSprite(b!)
      expectEq(doc.groups.value.length, 0, 'last member leaving removes the record')
      mustBeInvariantClean()
    })

    // -- createGroup command round-trip ----------------------------------------

    await assert('createGroup command exec/undo/redo round-trips', () => {
      const [a, , c] = fresh(4)
      commitPreparedCommand(createCreateGroupCommand([a!, c!]))
      expectEq(order(), ['2', '1', '3', '4'], 'exec splices the block')
      const gid = doc.findGroupOf(a!)?.id
      expectEq(gid !== undefined, true, 'group record created')
      expectEq(doc.groups.value[0]?.name, 'Group 1', 'default name')
      stack.undo()
      expectEq(order(), ['1', '2', '3', '4'], 'undo restores exact z-order')
      expectEq(doc.groups.value.length, 0, 'undo dissolves the record')
      stack.redo()
      expectEq(order(), ['2', '1', '3', '4'], 'redo re-splices')
      expectEq(String(doc.findGroupOf(a!)?.id ?? ''), String(gid), 'redo reuses the record id')
      mustBeInvariantClean()
    })

    // -- deleteGroup command round-trip -----------------------------------------

    await assert(
      'deleteGroup command removes members + record; undo restores both at exact z',
      () => {
        const [, b, c] = fresh(5)
        const gid = doc.createGroups([b!, c!])
        doc.renameGroup(gid, 'Deleteme')
        commitPreparedCommand(createDeleteGroupCommand(gid))
        expectEq(order(), ['1', '4', '5'], 'members deleted')
        expectEq(doc.groups.value.length, 0, 'record deleted')
        stack.undo()
        expectEq(order(), ['1', '2', '3', '4', '5'], 'members back at exact indices')
        expectEq(
          stateOf(gid),
          { name: 'Deleteme', spriteIds: [nameOf(b!), nameOf(c!)], visible: true },
          'record restored',
        )
        stack.redo()
        expectEq(order(), ['1', '4', '5'], 'redo deletes again')
        expectEq(doc.groups.value.length, 0, 'redo removes the record again')
        mustBeInvariantClean()
      },
    )

    // -- moveSpritesBetweenGroups command round-trip ------------------------------

    await assert('moveSpritesBetweenGroups command round-trips a cross-group move', () => {
      fresh(6)
      const g1 = doc.createGroups([freshRef(1), freshRef(4)])
      const g2 = doc.createGroups([freshRef(5)])
      commitPreparedCommand(createMoveSpritesBetweenGroupsCommand([freshRef(2)], g2, 5))
      expectEq(order(), ['1', '4', '2', '5', '3', '6'], 'sprite 3 moved to the top of g2')
      expectEq(
        stateOf(g2),
        { name: 'Group 2', spriteIds: [nameOf(freshRef(2)), nameOf(freshRef(5))], visible: true },
        'g2 membership updated',
      )
      stack.undo()
      expectEq(order(), ['1', '3', '4', '2', '5', '6'], 'undo restores exact z-order')
      expectEq(
        stateOf(g1),
        { name: 'Group 1', spriteIds: [nameOf(freshRef(1)), nameOf(freshRef(4))], visible: true },
        'undo restores g1',
      )
      expectEq(
        stateOf(g2),
        { name: 'Group 2', spriteIds: [nameOf(freshRef(5))], visible: true },
        'undo restores g2',
      )
      stack.redo()
      expectEq(order(), ['1', '4', '2', '5', '3', '6'], 'redo replays the move')
      mustBeInvariantClean()
    })

    await assert('ungroup command round-trips membership and emptied records', () => {
      const [, b, c] = fresh(5)
      doc.createGroups([b!, c!])
      commitPreparedCommand(createMoveSpritesBetweenGroupsCommand([b!, c!], null))
      expectEq(order(), ['1', '2', '3', '4', '5'], 'members stay in place')
      expectEq(doc.groups.value.length, 0, 'emptied record disappears')
      stack.undo()
      expectEq(
        groupsState(),
        [{ name: 'Group 1', spriteIds: [nameOf(b!), nameOf(c!)], visible: true }],
        'record restored',
      )
      stack.redo()
      expectEq(doc.groups.value.length, 0, 'redo ungroups again')
      mustBeInvariantClean()
    })

    // -- reorderGroup command round-trip ------------------------------------------

    await assert('reorderGroup command round-trips the block splice', () => {
      fresh(5)
      const gid = doc.createGroups([freshRef(1), freshRef(2)])
      commitPreparedCommand(createReorderGroupCommand(gid, 4))
      expectEq(order(), ['1', '4', '5', '2', '3'], 'block moved behind 5')
      stack.undo()
      expectEq(order(), ['1', '2', '3', '4', '5'], 'undo restores exact z-order')
      stack.redo()
      expectEq(order(), ['1', '4', '5', '2', '3'], 'redo replays the splice')
      mustBeInvariantClean()
    })

    // -- within-block reorder + reorderSprites command ----------------------------

    await assert('within-block slot move keeps group.spriteIds in array order', () => {
      const [, sb, sc, sd] = fresh(5)
      const gid = doc.createGroups([sb!, sc!, sd!]) // block at indices 1..3
      // Move the block's first member above its last member (the panel's
      // own-header drop placement): one splice through the slot-move
      // action handler, membership re-derived.
      const movedId = doc.sprites.value[1]!.id
      moveSpriteToSlot(movedId, 3)
      expectEq(order(), ['1', '3', '4', '2', '5'], 'member moved within the block')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: [nameOf(sc!), nameOf(sd!), nameOf(sb!)], visible: true },
        'membership follows the array order',
      )
      mustBeInvariantClean()
    })

    await assert('member nudge is one command and keeps membership in array order', () => {
      const [sa, sb] = fresh(5)
      const gid = doc.createGroups([sa!, sb!]) // block at indices 0..1
      session.replaceSelection([sa!])
      const undoableBefore = stack.stack.value.undoable.length
      nudgeSelectedZOrder(1)
      expectEq(stack.stack.value.undoable.length, undoableBefore + 1, 'one command for one nudge')
      expectEq(order(), ['2', '1', '3', '4', '5'], 'member moved one slot inside its block')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: [nameOf(sb!), nameOf(sa!)], visible: true },
        'membership follows the array order',
      )
      mustBeInvariantClean()
      stack.undo()
      expectEq(order(), ['1', '2', '3', '4', '5'], 'undo restores exact z-order')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: [nameOf(sa!), nameOf(sb!)], visible: true },
        'undo restores the membership snapshot',
      )
      stack.redo()
      expectEq(order(), ['2', '1', '3', '4', '5'], 'redo replays the order')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: [nameOf(sb!), nameOf(sa!)], visible: true },
        'redo re-applies the membership',
      )
      mustBeInvariantClean()
    })

    await assert('mixed multi-selection nudge (whole block + loose) is exactly one command', () => {
      fresh(6)
      doc.createGroups([freshRef(1), freshRef(2)]) // block at indices 0..1
      session.replaceSelection([freshRef(1), freshRef(2), freshRef(5)])
      const undoableBefore = stack.stack.value.undoable.length
      nudgeSelectedZOrder(1)
      expectEq(stack.stack.value.undoable.length, undoableBefore + 1, 'one command for one nudge')
      // Forward, so the ids process in reverse: the loose sprite sits at
      // the list end (its forward nudge clamps to a no-op), then the
      // whole selected block moves as a unit — twice, once per member,
      // which is the pre-existing nudge semantics the planner reproduces
      // against the draft order.
      expectEq(order(), ['1', '4', '5', '2', '3', '6'], 'planned draft order applied')
      expectEq(
        stateOf(doc.findGroupOf(freshRef(1))?.id),
        {
          name: 'Group 1',
          spriteIds: [nameOf(freshRef(1)), nameOf(freshRef(2))],
          visible: true,
        },
        'whole-block move keeps membership unchanged',
      )
      mustBeInvariantClean()
      stack.undo()
      expectEq(order(), ['1', '2', '3', '4', '5', '6'], 'undo restores exact z-order')
      stack.redo()
      expectEq(order(), ['1', '4', '5', '2', '3', '6'], 'redo replays the permutation')
      mustBeInvariantClean()
    })

    await assert('clamped and no-op nudges build nothing', () => {
      const [sa, sb] = fresh(5)
      doc.createGroups([sa!, sb!]) // block at indices 0..1
      const undoableBefore = stack.stack.value.undoable.length
      // Empty selection: nothing to nudge.
      nudgeSelectedZOrder(1)
      expectEq(stack.stack.value.undoable.length, undoableBefore, 'empty selection: no command')
      // Loose sprite at the list end: forward clamps.
      session.replaceSelection([freshRef(4)])
      nudgeSelectedZOrder(1)
      expectEq(stack.stack.value.undoable.length, undoableBefore, 'forward at list end: no command')
      // Member at its block's start edge: backward clamps.
      session.replaceSelection([sa!])
      nudgeSelectedZOrder(-1)
      expectEq(
        stack.stack.value.undoable.length,
        undoableBefore,
        'member at block start: no command',
      )
      // Whole block at the list start: backward clamps.
      session.replaceSelection([sa!, sb!])
      nudgeSelectedZOrder(-1)
      expectEq(
        stack.stack.value.undoable.length,
        undoableBefore,
        'whole block at list start: no command',
      )
      expectEq(order(), ['1', '2', '3', '4', '5'], 'nothing moved')
      mustBeInvariantClean()
    })

    await assert('project encode/decode survives a within-group member reorder', async () => {
      fresh(4)
      const gid = doc.createGroups([freshRef(0), freshRef(1)]) // block at indices 0..1
      // Swap the two members inside their block via the reorderSprites
      // command — the stale-membership case that used to make the saved
      // group fail the contiguity check on load.
      const ids = doc.sprites.value.map((sprite) => sprite.id)
      const swapped = [...ids]
      const first = swapped[0]
      swapped[0] = swapped[1]!
      swapped[1] = first!
      commitPreparedCommand(createReorderSpritesCommand(swapped))
      expectEq(order(), ['2', '1', '3', '4'], 'members swapped within the block')
      expectEq(
        stateOf(gid),
        { name: 'Group 1', spriteIds: ['2', '1'], visible: true },
        'membership reordered with the block',
      )
      const blob = await encodeDocument(doc.document.value)
      const decoded = await decode(await blob.arrayBuffer())
      const restored = fromSerialized(decoded)
      expectEq(restored.groups.length, 1, 'the reordered group survives restoration')
      const group = restored.groups[0]
      if (!group) throw new Error('restored group missing')
      expectEq(
        group.spriteIds,
        restored.sprites.slice(0, 2).map((sprite) => sprite.id),
        'restored membership is the array-order block',
      )
    })

    // -- deleteSprites keeps groups consistent --------------------------------------

    await assert('deleteSprites undo restores the member and the group record', () => {
      const [, b, c] = fresh(4)
      doc.createGroups([b!, c!])
      commitPreparedCommand(createDeleteSpritesCommand([c!]))
      expectEq(
        groupsState(),
        [{ name: 'Group 1', spriteIds: [nameOf(b!)], visible: true }],
        'exec drops the deleted id from membership',
      )
      stack.undo()
      expectEq(order(), ['1', '2', '3', '4'], 'undo restores the sprite')
      expectEq(
        groupsState(),
        [{ name: 'Group 1', spriteIds: [nameOf(b!), nameOf(c!)], visible: true }],
        'undo restores the membership',
      )
      mustBeInvariantClean()
    })
  } finally {
    restore()
  }

  logResults('groups', results)
  return results
}

/**
 * The i-th fixture sprite's id by creation ordinal (0-based) — stable across
 * the splices the ops under test perform, unlike array positions.
 */
function freshRef(ordinal: number): SpriteId {
  const id = fixtureSprites[ordinal]
  if (!id) throw new Error(`fixture sprite ordinal ${ordinal} missing`)
  return id
}
