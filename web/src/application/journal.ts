// application/journal.ts
//
// The application journal — the revision/event record the agent bridge's
// snapshots read (src/application/agentBridge.ts). Module-level, resets on
// reload, never persisted:
//
//  - `revision` — a monotonic committed-document revision. One increment
//    per *effective* document transition: a complete command exec/undo/redo,
//    a non-command rename or viewport transition, a document adoption, or a
//    startup restore. No-ops (a factory returning null, an unchanged
//    rename target) and `project-save` advance nothing. Recorded only after
//    the whole transition is coherent — selection policy applied, stack
//    bookkeeping done, status coordination settled.
//  - `sequence` — a monotonic event sequence covering every recorded event,
//    including session metadata.
//  - a bounded, metadata-only ring of the 200 most recent events. Session
//    events (selection, active tool, pointer sessions) are recorded here
//    too, but never move the revision.
//
// This module is a leaf: no store imports, no framework — only the
// serializable contracts in src/types/agent.ts. Instrumentation lives at
// the application's shared transition boundaries (command stack, rename,
// viewport, adoption/startup, session state), not inside UI surfaces.

import type { JournalEvent, DocumentEventKind, SessionEventKind } from '@/types/agent'
import type { CommittedCommand } from '@/types/command'

/** Bounded recent-events ring: metadata only, capped at 200 records. */
const RING_CAP = 200

let revision = 0
let sequence = 0
const ring: JournalEvent[] = []

/** The current committed-document revision (0 until the first transition). */
export function documentRevision(): number {
  return revision
}

/** The current journal event sequence (0 until the first event). */
export function eventSequence(): number {
  return sequence
}

/** The most recent `count` journal events, oldest first. */
export function recentJournalEvents(count: number = RING_CAP): JournalEvent[] {
  return ring.slice(Math.max(0, ring.length - count))
}

function append(event: JournalEvent): void {
  ring.push(event)
  if (ring.length > RING_CAP) ring.splice(0, ring.length - RING_CAP)
}

/**
 * Record one completed document transition: revision +1, then the event.
 * Callers record only after their transition is fully coherent — never
 * speculatively before the document actually changed.
 */
export function recordDocumentTransition(
  kind: DocumentEventKind,
  detail: string,
  command?: CommittedCommand,
): void {
  revision += 1
  sequence += 1
  append({
    sequence,
    kind,
    revision,
    detail,
    ...(command ? { command } : {}),
  })
}

/**
 * Record one session-metadata event (selection, active tool, pointer
 * session start/end). The sequence advances; the revision does not.
 */
export function recordSessionEvent(kind: SessionEventKind, detail: string): void {
  sequence += 1
  append({ sequence, kind, revision, detail })
}
