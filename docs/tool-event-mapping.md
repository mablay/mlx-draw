# Tool Event Mapping — bindings, sessions, and hotkeys

Two input maps run the canvas: per-tool pointer bindings and a central
keyboard registry. Both follow the same pattern — declarative entries with
availability conditions, matched at event time against live state — so
dispatch, a future shortcut cheat sheet, and any help surface all read from
one source of truth instead of hand-maintained copies that drift.

---

## Pointer bindings

**Anatomy of a binding.** Each entry declares the target it accepts
(empty canvas, a sprite, a selection handle), the event kind (click, drag,
wheel), the exact modifier set required (an empty set means none held), the
kind of pointer session it opens, and a human-readable description. Tools
declare their bindings explicitly — the table is a compact, readable
representation of everything a tool can do with the pointer.

**Resolution precedence.** The dispatcher consults the active tool's table
first, on the exact (target, event, modifiers) triple; global canvas
defaults (trackpad pan, shift-zoom, click-to-clear-selection,
click-to-select) only serve tools that did not bind the same triple. A tool
therefore silences inherited defaults simply by covering their triples —
the magic-mask tool binds plain and alt clicks on both canvas and sprites,
which suppresses the select bindings for as long as it is active, with no
dispatcher special-casing.

**A drag binding owns the whole gesture.** A drag binding matches the
pointerdown that begins the gesture; the following pointer moves are routed
through the pointer session it returns, and the session's end fires on
pointerup. Click-vs-drag decisions are made inside the session — by
screen-space pointer travel, never world-space thresholds, since the
viewport can zoom ten-thousand-fold. The select tool's
click-and-maybe-drag and its marquees are the canonical case: nothing is
decided at pointerdown.

**Order is meaning.** Within a tool's table, the first matching binding
wins. A tool whose gestures depend on session state therefore keeps one
binding per (target, modifier) combination and branches on state inside
the handler: the magic-mask tool's plain press pulls out the frame while
framing and commits a prompt point while a session is live. Two sibling
bindings — one for the drag, one for the click — could not both be
reachable, because the first match would permanently shadow the other; the
state check inside the handler is the only reliable discriminator.

**The 3D Turn tool** binds three drags on both canvas and sprites: a plain
drag orbits the mesh about its pivot, shift-drag rolls it and alt-drag moves
it. Its plain drag also carries the click that sets the pivot, decided by
screen-space travel at release, for the same reason the select tool decides
click versus drag inside its session. Its session keys — backspace resets,
Enter applies, Escape cancels — and the `r` key that enters the tool sit in
the hotkey table; they are available only in the matching session state, so
outside a session backspace still deletes the selection.

**The brush tool** binds a plain drag on both sprites and canvas, plus its
alt-modified drags (size, hardness, opacity) on sprites. The plain drag
paints; which sprite it paints is decided in the handler from the selection,
as the [brush live preview](frontend/brush-live-preview.md#which-sprite-the-brush-paints)
describes, so a press on empty canvas beside the one selected sprite still
starts a stroke on it.

**The Generate tool** adds to the select tool's bindings a plain drag that
places an empty sprite while nothing is selected. While a Replace area is
edited, its plain and alt presses paint, pick objects and adjust the brush
size instead (see
[selecting an area](frontend/replace-area.md#selecting-an-area)).

**The Crop tool** binds only a click on a sprite, which picks the one to crop
while none is. Its frame's handles take their own presses, and a press anywhere
else does nothing. Its session keys sit in the hotkey table.

**The Liquify tool** binds a plain drag and an alt drag on both canvas and
sprites. The plain drag pulls out the rect while framing and paints a stroke
while editing, branching on session state as the magic-mask tool does; the
alt drag paints a stroke with the brush mode reversed. Its mode letters,
backspace, Enter, Escape, the size nudges and Cmd+Z / Shift+Cmd+Z (stroke undo
and redo) sit in the hotkey table, available only while a session is live, so
they pre-empt the global bindings on the same keys for exactly that long. While
unapplied Liquify strokes or [Magic Mask](magic-mask.md#the-session) points
exist, the other tools' keys and toolbox buttons are refused with a hint.

**The text tool** binds a plain drag on both canvas and sprites. A press on a
text box hands the gesture to the select tool's click-and-move session; any
other press draws a new text box, and a release within a few screen pixels
of the press is a click that clears the selection instead (see
[text boxes](frontend/text-boxes.md#the-text-tool)). Its `k` key sits in the
hotkey table.

**Session kinds** name what a gesture opens (a marquee, a paint stroke, a
magic-mask frame drag, a point commit). They give logs, tests, and help
surfaces a stable vocabulary without carrying behavior of their own.

**A session commits once, at its end.** Pointer sessions keep their
high-frequency previews local (drag ghosts, live transform) and produce
exactly one commit at gesture end. Commit paths with plain-data inputs
(transform deltas, an empty-sprite placement) dispatch semantic actions;
raster-backed sessions (a brush stroke's rasters, a decoded image import,
a Magic Mask cut-out or removal patch) build their prepared command and commit it through
the same command stack. Either way the gesture is one undoable unit —
never one per frame.

---

## Keyboard hotkeys

**One central registry.** Every keyboard shortcut lives in a single table,
dispatched at window level. An entry carries the combo (a key plus an
exact modifier set), a description, an availability predicate evaluated at
keydown, and the action to run.

**Document intents dispatch, they don't mutate.** A document- or
job-touching entry resolves its payload from the current
selection/preferences and dispatches it through the application action
registry (see [frontend/application-actions](./frontend/application-actions.md)).
It never imports a command constructor or a document mutator: a hotkey and
a panel affordance produce identical state because they dispatch the same
action, and a dispatching binding's availability is exactly the resolved
action's registry-owned availability — the hotkey can never dispatch an
intent dispatch would reject. Pure preference/chrome handlers (tool
switching, brush settings, panel toggles, Magic Mask session keys) stay
direct: they are session/preference state, not document transitions.

**Matching is first-available-match-wins.** The first entry whose combo
matches *and* whose availability holds runs. A matching combo with a false
predicate is skipped without consuming the key, and the scan continues —
which is what lets one key serve different states cleanly. Enter/r/i/c
apply Magic Mask actions while refining (Enter and `r` open Remove's grow
step, `r` pre-empting the 3D Turn tool key, and `i` Isolate's; in the grow
step they apply, and Esc returns to refining before the session cancel
sees it; `c` Copy); backspace removes a magic-mask point while
refining, resets a 3D Turn while turning, and deletes the selection
otherwise. Entries that must pre-empt an
always-available one (never typing `b` into the brush paint-mode key
mid-session) simply sit before it in the table.

**Availability does the gating.** The dispatcher knows nothing about
individual features — the predicates carry it. Selection-scoped actions
stand down on their own when the selection is empty (a magic-mask session
clears the selection, so delete/duplicate/flatten are unreachable without
extra rules); document-mutating actions that need no selection, like undo
and redo, declare their extra condition — "no magic-mask or 3D Turn session live" —
in their own predicates; the same predicate also excludes a live 3D Turn
session.

**Guards, in order.** The destructive confirm modal blocks every hotkey.
Editable targets keep native text editing, meta-combos included — ⌘Z in
the generation prompt is text undo, not document undo — except entries
that opt in explicitly. Exactly one binding must fire from inside a
focused textarea (toggling the generation panel), and it is a meta-combo
for exactly that reason: a plain letter could never reach it once the
textarea holds focus.

**Keyboard-layout rule.** Every combo must work unmodified on German
QWERTZ and US layouts alike. Punctuation that Option/AltGr generates never
appears in a combo — it would arrive carrying `alt` and never match. This
is why brush-size and z-order nudges use comma/period rather than brackets.

**Hold gestures live beside the table.** The registry runs actions at
keydown only. The one hold gesture — the eyedropper's `w` — arms on
keydown and disarms on keyup, tool switch, or window blur, with the same
guards the dispatcher applies.

**The tables are the cheat sheet.** Because descriptions and availability
conditions are data, a shortcuts-help view can render straight from the
same tables dispatch uses. No documentation copy exists to fall out of
sync.
