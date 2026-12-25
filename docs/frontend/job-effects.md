# Job Effects

One generation runs at a time, app-wide — no queue, no retry. All of that
asynchronous work belongs to the **generation effect runtime**; commands
own document transitions. The split is the core invariant of the
architecture:

- A submission pushes a **pure submission command** (document insertion
  only) and then starts the effect exactly once, outside the command's
  `exec`. The command's `exec`/`redo` replays captured document and
  selection state and never touches the transport, so a settled redo
  cannot submit again — no network call happens anywhere in command
  execution.
- The effect runtime owns everything asynchronous: the preparation
  reservation, the resolved seed and preference write, the transport
  handle, the client job identity, cancellation, preview and final frame
  decoding, the terminal latch, toasts, and the prompt/token-count
  metadata the Generation Panel displays.

## Submission flow

Every submission — text-to-image generate, single-sprite redraw,
selection-bbox redraw — follows the same sequence:

1. **Reserve synchronously.** A re-entry guard refuses a second
   submission while one is active, including a redraw's extract-encode
   window, during which no command or sprite exists yet.
2. **Prepare.** Dimensions come from the size contract (computed from the
   source's aspect, not its raw raster size); a redraw extracts the
   flattened composite and encodes it.
3. **Revalidate after every await.** When the encode fails, or the source
   sprites have disappeared (deleted, or undone away) while encoding, the
   submission aborts cleanly: no command, no sprite, no POST.
4. **Push the pure submission command**, then **start the effect once**.
   The command's `exec` inserts the pending sprite — placement re-read
   from live document state at exec time (a single-source result directly
   above its source; a selection-bbox result above the shared block's
   topmost member when all sources share one group, else on top of the
   stack) — so redo lands it correctly even after unrelated edits.

The seed is resolved (fixed / random / increment) and written back into
the persisted generation preferences **once per actual submission
attempt** — never on redo — so a settled replay does not advance an
increment series.

## Undo and redo semantics

- **Undo of an active submission** removes the pending sprite, requests
  transport cancellation, and reports a non-redoable undo outcome: the
  command is consumed and the whole redo branch is discarded, so redo
  can never re-run a submission. The public active-job state clears only
  when that job reaches its terminal callback — undo does not clear it,
  and a late terminal event of the detached job stays silent.
- **Undo/redo after a terminal state** (completion, failure, or attached
  cancellation) replays the settled result: identical sprite id, pixels,
  status, placement, group membership, and selection, with zero new
  transport calls. Attached failure/cancellation keep the latest frame as
  an idle, redoable result rather than discarding it.

## Event semantics

- **Terminal latch.** Exactly one terminal callback acts: a stale or
  duplicate terminal event (a late final frame after an error, a second
  done) is ignored and its bitmap closed; previews arriving after the
  terminal latch are closed, never written.
- **Attached events** (the sprite is still in the document and the
  submission was not undone or deleted away): streamed previews replace
  the pending sprite's content through the write funnel; attached
  completion swaps the final content, marks the sprite idle (no history
  entry — effect state is not command state), toasts, and starts the
  auto-caption through the shared rename transition, which only fills a
  null name and re-guards after its await. The caption never blocks the
  terminal signal, but it is part of the effect's settlement.
- **Detached events** (after undo or a pending delete): no write, no
  toast, no caption — and never a clear of a newer job's state.

## Cancellation seam

A semantic cancel-active-job action requests transport cancellation for
the in-flight submission; terminal handling stays with the job's own
callbacks (idle sprite, toast, active-job clear), and nothing in the
cancellation path touches the document. The action is registered for
undo, deletes, tests, and agent use — deliberately no panel button
or hotkey exists for it in this design.

## Settlement

Each submission also produces one **settlement**: a promise that resolves
after preparation, the terminal latch, the final or status writes, detached
handling, and any attached auto-caption. It carries the job outcome — job
id, sprite id, `completed`, `failed`, or `cancelled`, and whether the
effect was detached — and a separate caption outcome (`applied`,
`skipped`, or `failed`, with an optional name or reason). A caption
failure is never a job failure, and expected caption failures never throw.
The active job returning to null stays the UI's terminal signal; the
settlement is what semantic dispatch awaits (see
[agent bridge](./agent-bridge.md)). Submissions refused before a job
exists — busy, a missing source, a failed preparation — resolve as
refusals instead. Cancel, pending deletes, and active undo await the same
settlement, and a late event after detachment can never settle or clear a
newer effect.

## Pending-delete cancellation

Deleting a pending sprite — via the sprite delete or a group delete that
includes it — cancels its job through the job id recorded on its pending
status and detaches the effect. Undoing such a delete restores the
detached sprite **idle** with its latest captured raster: a pending
zombie is never resurrected and inference is never resumed.

## Stack independence and the busy guard

Command-stack trimming (the FIFO cap) and stack clearing never cancel a
live effect — the effect's lifetime is owned by the job, not by history.
Document adoption ("New project", upload, dropped project file) remains
refused while an effect is active, and the guard reads the busy state
that also covers a redraw's encode window, so an in-flight preparation
blocks replacement just like a running job.

## Read projection

The runtime exposes one read surface: the active job (whose `→ null`
transition is the authoritative terminal signal), the busy state (active
job or in-flight preparation), the last prompt and per-encoder token
counts, and the submission/cancel entries. Panels, guards, and the
graphics harness read through that projection; the action registry's
generation handlers delegate to it, so a hotkey, the panel, and a direct
call produce identical submissions.
