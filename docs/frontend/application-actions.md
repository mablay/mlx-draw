# Application Actions

Actions are the one semantic entry point the UI shares. An action is a
serializable, discriminated intent: a stable action ID plus a plain-data
payload — sprite/group/Job ids, numbers, transforms, generation parameters.
A payload never carries functions, DOM objects, canvases, blobs, sprites,
or raster surfaces: actions must survive a JSON round-trip, because the
same vocabulary serves hotkeys, panels, pointer commit paths, and agent
calls alike (see [agent bridge](./agent-bridge.md)).

## Registry-owned availability and dispatch

Every action type is registered once, with:

- an **availability** predicate — evaluated against live state. It is the
  one home for an intent's gates, so hotkeys, panels, and dispatch all
  consult (and stay in sync with) the same conditions instead of
  duplicating per-surface predicates;
- a **handler** — separately callable application function that produces
  the transition.

`dispatchAction(action)` resolves the intent:

- **Availability is revalidated at dispatch.** An unavailable intent
  returns a structured `rejected` result with a user-facing reason —
  dispatch never throws, and expected failures never surface as unhandled
  rejections.
- **Synchronous document actions commit before the returned promise
  settles.** A handler that runs synchronously inside the dispatch call
  has already applied its document transition by the time callers can
  await the result.
- **Results are structured**: `applied` (the intent ran and produced its
  transition), `no-op` (the intent was valid but changed nothing — an
  edge-clamped nudge, a no-op visibility press — and no history entry
  exists), or `rejected` (availability failed at dispatch, or the handler
  failed). Handlers own their user-facing toasts. A result reports the
  actual outcome: a command that built nothing is a `no-op`, a failed
  save is `rejected`, and a result names the sprites and groups it
  modified. Referenced ids are validated by availability, so an unknown id
  is rejected rather than silently ignored.
- **Generation actions settle.** Generate, redraw, cancel, and deletes or
  undos that detach a live job resolve only after the effect's terminal
  handling and any attached auto-caption, with the job outcome and the
  separate caption outcome in the result.

## Two entry points, one implementation

Actions and prepared commands converge on the same command factories and
the same single command stack; `exec`/`undo` logic is never duplicated
per surface:

- **`dispatchAction`** — semantic actions: document edits, generation
  intents, renames, viewport changes, project lifecycle, history
  operations. The 3D Turn apply is one of them: its pose is plain data, and
  the handler may run the geometry inference before it commits. Magic
  Mask's Remove and Isolate are too (`object-remove`, `object-isolate`):
  their scope, points, grow and fade are plain data, and the handler runs
  the segmentation and the fill before it commits the command the pointer
  session builds (see [object removal](../object-removal.md)).
- **Prepared-command commit** — raster-backed gestures that already built
  a command: brush strokes, decoded image imports, Magic Mask results.
  Their inputs are rasters, not plain data, so they bypass action payloads
  and enter the same stack directly. Semantic fill and paint-stroke
  actions carry plain data (a color, brush settings, local points) and
  build the same raster command through the same stroke rasterizer, so
  pointer and semantic strokes produce identical bytes.

## Scope: what routes through the registry

- **Every hotkey.** A hotkey entry resolves its payload from the current
  selection/preferences and dispatches; it never imports command
  constructors or document mutators. A dispatching binding's availability
  is exactly its resolved action's availability, so a hotkey can never
  dispatch an intent dispatch would reject — first-available-match-wins
  scanning, exact combo matching, editable-target guards, and hold
  gestures are unchanged (see [tool-event-mapping](../tool-event-mapping.md)).
- **Panel and tool document/job changes** — the Sprites Panel's
  visibility toggles (sprite and group), renames, and reorder drops; the Generation
  Panel's submissions; the pointer commit paths whose inputs are plain
  data (sprite transforms at gesture end, empty-sprite creation).
- **Non-undoable transitions too.** Renames and viewport pan/zoom are
  deliberate non-command transitions — but they still dispatch as actions,
  so availability and application stay registry-owned. They never clear
  the redo branch.
- **Project lifecycle.** New/save run through action handlers that
  centralize the active-job refusal, selection clearing, and stack
  clearing (see [job effects](./job-effects.md) for the guard's shape).
- **Pure preference/chrome handlers may stay direct** — tool switching,
  brush settings, panel visibility, snapping toggles: session/preference
  state, not document transitions.

Pointer sessions keep local high-frequency previews (drag ghosts, live
transform) and dispatch or commit exactly once at gesture end.

## Handler reuse without dispatch cycles

Registry handlers are separately callable application functions, so
asynchronous effects can apply non-command transitions without
dispatching or importing the registry — auto-captioning after generation
completes reuses the shared rename transition that the `sprite-rename`
action handler also uses; document adoption is shared by the `project-new`
and `project-open` handlers and the upload/drop flows. The `project-save`
handler is the save flow the burger menu and ⌘S run
([projects folder](./projects-folder.md#saving)).

## Enforcement

The UI layers — components, hotkeys, tools — may not import the write
document store, the command stack, individual command constructors, or
the direct job-submission entries. They read the document through the
read projection and write through the application entry points; the lint
configuration enforces this. Self-checks, graphics fixtures, startup
restore, and the application modules themselves sit outside the
restriction: they are the implementation the UI calls into.
