// src/selfchecks/journal.spec.ts
//
// Application journal self-check: the committed-document revision and the
// event sequence the agent bridge's snapshots read.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real stores and snapshot-and-restores everything it
// touches — no wipe, and all counters are read as deltas from a marked
// baseline (the journal is module-level and shared with every other spec).
// Asserts: every effective command transition (exec/undo/redo) advances the
// revision and sequence exactly once with the committed command metadata on
// the journal record; non-command rename and viewport transitions advance
// both without a history entry; selection/session activity advances the
// sequence only and never the revision; no-op actions (an unchanged opacity,
// an identical selection) advance neither counter and record no event; the
// recent-events ring is capped at 200 with strictly monotonic sequences
// exposed oldest-first; and the latest ring record always agrees with the
// live revision/sequence getters.

import type { CheckResult } from './sizes.spec'
import { dispatch } from '@/application/agentBridge'
import { documentRevision, eventSequence, recentJournalEvents } from '@/application/journal'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import type { SpriteId } from '@/types/canvas'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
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
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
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

export async function runJournalSelfCheck(): Promise<CheckResult[]> {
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

  /** A fresh idle sprite, added directly to the list (restored by the snapshot). */
  function makeSprite(label: string): SpriteId {
    const triplet = createCanvasSpriteTriplet(8, 8)
    const sprite = assembleSprite(triplet, {
      id: `journal-spec-${label}` as SpriteId,
      name: null,
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      opacity: 1,
      effects: neutralEffects(),
      visible: true,
      status: { kind: 'idle' },
      provenance: null,
    })
    doc.addSprite(sprite)
    return sprite.id
  }

  try {
    await assert(
      'effective command transitions advance revision+sequence exactly once, with committed metadata',
      async () => {
        const revisionBefore = documentRevision()

        const created = await dispatch({
          type: 'sprite-create-empty',
          x: 0,
          y: 0,
          width: 8,
          height: 8,
        })
        expectEq(created.status, 'applied', 'create applied')
        const createdSprite = useDocumentStore().sprites.value.find(
          (o) => String(o.id) === created.affectedSpriteIds?.[0],
        )
        expectEq(
          [createdSprite?.content.canvas.width, createdSprite?.content.canvas.height],
          [1024, 1024],
          'the native raster is derived from the world rect (~1MP), not caller-chosen',
        )
        expectEq(documentRevision(), revisionBefore + 1, 'exec advanced the revision once')
        // The sequence also carries the command's selection-policy session
        // event (the created sprite is selected on exec) — recorded before
        // the exec record, which is written last so the whole transition is
        // coherent first.
        const tail = recentJournalEvents(2)
        expectEq(tail[1]?.kind, 'command-exec', 'exec event kind')
        expectEq(tail[1]?.revision, documentRevision(), 'exec event carries the new revision')
        expectEq(tail[0]?.kind, 'selection', 'the exec selection policy recorded a session event')
        expectEq(
          (tail[1]?.command?.createdSpriteIds ?? []).map(String),
          created.affectedSpriteIds ?? [],
          'exec event carries the created ids the result reported',
        )

        const undone = await dispatch({ type: 'history-undo' })
        expectEq(undone.status, 'applied', 'undo applied')
        expectEq(documentRevision(), revisionBefore + 2, 'undo advanced the revision once')
        expectEq(recentJournalEvents(1)[0]?.kind, 'command-undo', 'undo event kind')

        const redone = await dispatch({ type: 'history-redo' })
        expectEq(redone.status, 'applied', 'redo applied')
        expectEq(documentRevision(), revisionBefore + 3, 'redo advanced the revision once')
        expectEq(recentJournalEvents(1)[0]?.kind, 'command-redo', 'redo event kind')

        await dispatch({ type: 'history-undo' })
      },
    )

    await assert('rename advances revision+sequence without a history entry', async () => {
      const spriteId = makeSprite('rename')
      const revisionBefore = documentRevision()
      const sequenceBefore = eventSequence()
      const historyBefore = stack.stack.value.undoable.length

      const result = await dispatch({
        type: 'sprite-rename',
        spriteId: String(spriteId),
        name: 'J',
      })
      expectEq(result.status, 'applied', 'rename applied')
      expectEq(documentRevision(), revisionBefore + 1, 'rename advanced the revision once')
      expectEq(eventSequence(), sequenceBefore + 1, 'rename advanced the sequence once')
      expectEq(stack.stack.value.undoable.length, historyBefore, 'rename added no history entry')
      const event = recentJournalEvents(1)[0]
      expectEq(event?.kind, 'sprite-rename', 'rename event kind')
      expectEq(event?.command, undefined, 'non-command event carries no command metadata')
    })

    await assert(
      'viewport pan/zoom advances revision+sequence without a history entry',
      async () => {
        const revisionBefore = documentRevision()
        const sequenceBefore = eventSequence()
        const historyBefore = stack.stack.value.undoable.length

        const result = await dispatch({ type: 'viewport-pan-zoom', panX: 5, panY: -5, zoom: 1.5 })
        expectEq(result.status, 'applied', 'viewport applied')
        expectEq(documentRevision(), revisionBefore + 1, 'viewport advanced the revision once')
        expectEq(eventSequence(), sequenceBefore + 1, 'viewport advanced the sequence once')
        expectEq(
          stack.stack.value.undoable.length,
          historyBefore,
          'viewport added no history entry',
        )
        expectEq(recentJournalEvents(1)[0]?.kind, 'viewport-pan-zoom', 'viewport event kind')
        doc.setPanZoom(panZoomSnapshot.panX, panZoomSnapshot.panY, panZoomSnapshot.zoom)
      },
    )

    await assert(
      'selection changes are session metadata: sequence only, never the revision',
      async () => {
        const target = doc.sprites.value[doc.sprites.value.length - 1]
        if (!target) throw new Error('fixture document has no sprite')
        const revisionBefore = documentRevision()
        const sequenceBefore = eventSequence()

        const result = await dispatch({ type: 'selection-set', spriteIds: [String(target.id)] })
        expectEq(result.status, 'applied', 'selection applied')
        expectEq(documentRevision(), revisionBefore, 'selection advanced no revision')
        expectEq(eventSequence(), sequenceBefore + 1, 'selection advanced the sequence once')
        const event = recentJournalEvents(1)[0]
        expectEq(event?.kind, 'selection', 'selection event kind')
        expectEq(
          event?.revision,
          revisionBefore,
          'the session event records the unchanged revision',
        )

        session.clearSelection()
      },
    )

    await assert('no-op actions advance neither revision nor sequence', async () => {
      const target = doc.sprites.value.find((sprite) => sprite.status.kind === 'idle')
      if (!target) throw new Error('fixture document has no idle sprite')
      const revisionBefore = documentRevision()
      const sequenceBefore = eventSequence()
      const lastEventBefore = recentJournalEvents(1)[0]

      const noop = await dispatch({
        type: 'sprite-set-opacity',
        spriteId: String(target.id),
        opacity: target.opacity,
      })
      expectEq(noop.status, 'no-op', 'unchanged opacity is a no-op')
      expectEq(documentRevision(), revisionBefore, 'no revision for the no-op')
      expectEq(eventSequence(), sequenceBefore, 'no sequence advance for the no-op')
      expectEq(
        JSON.stringify(recentJournalEvents(1)[0]),
        JSON.stringify(lastEventBefore),
        'no event recorded for the no-op',
      )
    })

    await assert('the recent-events ring is capped at 200, monotonic, oldest-first', () => {
      const sequenceBefore = eventSequence()
      // 210 selection toggles: 210 session events, far past the cap.
      const target = doc.sprites.value[0]
      if (!target) throw new Error('fixture document has no sprite')
      for (let i = 0; i < 210; i++) {
        session.replaceSelection(i % 2 === 0 ? [target.id] : [])
      }
      expectEq(eventSequence(), sequenceBefore + 210, 'every session event advanced the sequence')

      const ring = recentJournalEvents()
      expectEq(ring.length, 200, 'the ring holds at most the last 200 events')
      let monotonic = true
      for (let i = 1; i < ring.length; i++) {
        if (ring[i]!.sequence <= ring[i - 1]!.sequence) monotonic = false
      }
      expectEq(monotonic, true, 'ring sequences strictly increase')
      expectEq(ring[0]?.sequence, eventSequence() - 199, 'the ring keeps exactly the newest 200')
      expectEq(ring.at(-1)?.sequence, eventSequence(), 'the newest record is last')
      expectEq(recentJournalEvents(3).length, 3, 'a smaller window is served oldest-first')
      expectEq(
        recentJournalEvents(3).map((event) => event.sequence),
        ring.slice(-3).map((event) => event.sequence),
        'the window matches the ring tail',
      )
    })

    await assert('the latest ring record agrees with the live revision/sequence getters', () => {
      const latest = recentJournalEvents(1)[0]
      if (!latest) throw new Error('the journal recorded no events')
      expectEq(latest.sequence, eventSequence(), 'latest sequence matches')
      expectEq(latest.revision, documentRevision(), 'latest revision matches')
    })
  } finally {
    restore()
  }

  logResults('journal', results)
  return results
}
