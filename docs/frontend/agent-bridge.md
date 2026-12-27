# Agent Bridge

The agent bridge is a development-only, versioned module for operating the
canvas semantically, inspecting its structured state, and verifying the
result with independent pixel captures. It owns no document state and no
rendering of its own: it reuses the application action registry, the
single command stack, the generation effect runtime, and the scene
renderer.

## Consumption contract

- The bridge is consumed by **in-page dynamic import** from an automation
  driver (Playwright or the Chrome DevTools Protocol). It is never
  attached to a browser global, has no server transport, and is never
  imported by the application itself, so the production build does not
  contain it. The exact import recipe lives in the repository's agent
  instructions.
- The module exports `apiVersion` (currently `1`). Incompatible changes to
  its methods or result shapes require a version bump; additive optional
  fields do not.
- Every result carries the API version. Expected failures — malformed
  input, unknown ids, unavailable actions, backend errors — come back as
  structured results, never as thrown errors.

## Six methods

| Method                                | Purpose                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `listActions()`                       | Sorted, compact action IDs with one-sentence summaries.                                          |
| `describeAction(type, candidate?)`    | Description and JSON Schema; with a candidate: validation, availability, any refusal reason.     |
| `dispatch(action)`                    | Validate untrusted JSON, run the action through the registry, resolve once it has truly settled. |
| `snapshot()`                          | A fresh, detached JSON description of live state.                                                |
| `capture(spec)`                       | Pixel capture of the stage, the fitted document, one sprite, or a world region.                  |
| `describeCapture(spec, question)`     | A VLM text description of an offscreen capture.                                                  |

There is deliberately **no general wait method**: completion is built into
each operation (see below).

## Dispatch and completion

`dispatch` validates the input against the action's strict schema, then
calls the same dispatch path hotkeys and panels use — availability is
evaluated by the registry's own predicate, never duplicated in the bridge.
A malformed payload, an unknown action type, or an unknown or unavailable
referenced id is a structured `rejected` result with the validation issues
and no mutation. Results carry the final committed revision and, where
applicable, the affected sprite and group IDs taken from the command's own
metadata, so created IDs are returned directly.

Resolution means the work is done:

- **Document actions** resolve after their document transition is
  committed. A no-op (an edge-clamped nudge, an unchanged opacity, painting
  nothing) reports `no-op` and creates no history entry and no revision.
- **Save** resolves after the IndexedDB write and the projects-folder file
  write, or the download initiation — never the OS download's end.
  Failures reject while keeping the user-facing toast.
- **Generation actions** (generate, redraw, cancel, and deletes or undos
  that detach a live job) resolve after the effect's terminal handling and
  any attached auto-caption. Preparation, busy, or source failures are
  rejections. Once submitted, the result is `applied` with a job outcome
  — job id, sprite id, `completed | failed | cancelled | blocked`, and whether the
  effect was detached. An inference failure is a job outcome, not a
  rejection.
- **Auto-caption** has its own outcome (`applied`, `skipped`, or `failed`
  with optional name or reason); its failure never fails the generation.
- **Object removal** (`object-remove`, `object-isolate`) resolves after the
  segmentation, the fill and the command's commit; a backend failure rejects.
- A caller-side timeout never counts as success and never cancels work. A
  still-running job stays visible in the snapshot; the cancel action stops
  it and removes its unfinished sprite.

## Action vocabulary for automation

Beyond the shared document, group, ordering, viewport, project, history,
and generation actions, the registry carries actions that exist so
automation can drive everything semantically:

- **Selection** — replace the whole selection with named sprites (empty
  clears; unknown ids reject; an identical set is a no-op). Selection is
  session state, so it is not undoable and keeps the redo branch.
  Z-order nudges use it. There is no active-tool action.
- **Appearance** — set one sprite's opacity or one of its effects, or
  show or hide one group, through the same commands the panel uses.
- **Fill** — replace an idle sprite's entire content with one opaque
  `#RRGGBB` color, preserving mask, opacity, transform, visibility, group,
  status, and provenance. An already-solid content raster is a no-op.
- **Replace area** — edit it and run Patch ([Replace area](./replace-area.md#automation)).
- **Paint stroke** — an explicit target (sprite content with a color,
  sprite content in erase mode without a color — the eraser — or the mask
  in reveal or erase mode, the latter being the UI's "hide"), brush
  settings, and 1–4096 finite points in the sprite's local raster space.
  Out-of-bounds points are clipped. Pending sprites and a conflicting live pointer stroke reject.

Fill and paint stroke run through the same raster stamping and the same
paint command that pointer strokes use, so the two paths are byte-equivalent
for the same local points.

The redraw action's Expand variant takes its frame as an integer extension
per side in sprite pixels (negative crops); left out, the Generation Panel's session
frame is used. A refusal reports the panel's reason ([Expand](./expand.md)).

## Revisions and the journal

A monotonic **document revision** counts committed document transitions:
each effective command execute, undo, or redo; each non-command rename or
viewport transition, and each document adoption or startup restore.
Generation previews and results are effect state rather than commands, so
they do not move the revision; callers learn about them from the job
outcome and a fresh snapshot. Selection, active-tool, and pointer activity
are recorded as session events but never move the revision. Live slider
previews and transient Magic Mask frame changes do not move it; their
command-backed commits do.

An **event sequence** numbers every recorded event, and a bounded ring of
the 200 most recent events (metadata only) is kept for inspection.
Revision and sequence reset on reload, are never persisted, and are not
content hashes: they order transitions within one page session only.

## Snapshots

`snapshot()` is computed on demand and is never persisted or scheduled. It
contains:

- revision, event sequence, document identity and name, canvas settings;
- every sprite's identity, name, transform, native dimensions, opacity,
  effects, own visibility, status, provenance, z-index, and group
  membership; every group with its ordered members, visibility, and
  collapse state;
- selection, active tool, a pointer-session summary (for a stroke: the
  sprite, the layer — content or mask — and the mode: paint, erase, or
  reveal), and the viewport;
- the Generation Panel mode, the active job (with its redraw variant) and busy state, and a Magic
  Mask session summary (state, point count, in-flight flag, live candidate size out of how many);
- the selected sprite's Replace area (box, coverage) and whether a Patch runs;
- the Expand session frame (sprite, extension per side in sprite pixels; absent while it changes nothing)
  with its render plan (render size, scale, the render-pixel window the result keeps) or its refusal;
- a Liquify session summary (state, scope kind, the sprite showing the live
  warp, the number of strokes that show, whether a stroke redo is available);
- history counts with the top undoable and redoable command summaries, and the projects folder (state, name, the document's file, unsaved marker);
- the recent journal events and the **structural invariant violations**.

It never contains closures, canvases, blobs, raster arrays, or images.

The invariant inspector is read-only and shared with the self-checks. It
verifies unique sprite and group IDs, that every selected ID exists, equal
content, mask, and composite dimensions, finite and in-range numeric values
(transform, opacity, effects, canvas settings), boolean group visibility,
group membership (single membership, contiguous z-blocks, member order),
and valid pending-job relationships — without rejecting a legitimately
detached job. An empty list means the document is structurally sound; it
says nothing about whether pixels are right.

## Captures

`capture` first settles rendering: it awaits the reactive framework's
flush, drains pending animation-frame draws, and synchronously draws the
registered stage. The revision and event sequence are then stamped at that
synchronous render time, so later asynchronous encoding cannot relabel the
pixels. Four forms exist:

- **stage** — the stage as rendered, including viewport, selection, and
  tool overlays, without any panels around it;
- **document-fitted** — the fitted document through the export flattening;
- **sprite** — one sprite with opacity and effects, native dimensions;
- **region** — a world rectangle through the flattened-clip extraction redraw uses.

The offscreen forms keep the existing export semantics for inclusion
(effective visibility), opacity, effects, and hidden or pending sprites.
The result has dimensions, the revision stamps, a SHA-256 over the raw RGBA
bytes (row-major from the top-left pixel), requested RGBA samples at
in-bounds output coordinates, and optionally a base64 PNG. Unknown sprite IDs, invalid rectangles, and
out-of-bounds samples are structured rejections. Captures are detached
throwaway surfaces and never touch the document.

There is no oracle that recomputes pixels with the same code path under
test. Raster correctness is asserted against known RGBA samples,
independently derived expectations, and reviewed golden artifacts.

## VLM descriptions and their limits

`describeCapture` answers a question about a fitted-document, sprite, or
region capture (never the stage). The raster is composited over an
explicit opaque white background — captures are transparent where nothing
is drawn — and sent through the app's normal describe transport with a
60-second guard. The result echoes the question and returns the raw
answer, the model identity and immutable revision from the backend, the
capture metadata, and **two hashes**: the raw capture and the
white-composited VLM input. Backend errors and timeouts are structured rejections.

The answer is a description, never a verdict. No confidence is invented,
and text never replaces an exact raster assertion. The capability is
gated by a measured quality check against the real backend (see
[graphics harness](../gfx-test-harness.md)): fixed closed-label probes
must answer correctly and identically across two full passes, and
open-ended scenes must be reviewed by a person for material false
statements. Changed answers, model, revision, or prompts fail the gate
until re-reviewed. The small local model ([VLM backend](../backend/vlm.md))
is reliable for coarse facts — colors, counts, relative position and size
— and can be wrong about fine detail.
