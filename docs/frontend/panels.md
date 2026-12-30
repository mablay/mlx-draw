# Floating Panels: Lifecycle & State

Scope: the lifecycle of the app's floating panels and the persistence of
UI state. The floating layout/layering model itself lives in
`ux-layout.md`; tool behavior has its own documents.

---

## Panel lifecycles

Two lifecycles cover all panels: _persistent_ (the user controls visibility
directly — toolbox, command palette, sprites panel) and _contextual_
(visibility is derived from what's selected/active — brush settings,
generation form). Contextual panels can be pinned open by the user, at
which point they behave like a persistent one until unpinned.

- **Tool-driven** (Brush Settings, Generation Panel): bound 1:1 to the active tool. Mounts on
  tool activation, unmounts on deactivation. No independent close button —
  closing it _is_ switching tools.
- **Target-driven** (Sprites Panel, Selection Handles): bound to whether a
  valid target exists (selected sprite). They track the target 1:1 unless
  explicitly pinned.
- **User-driven** (Floating Toolbox, Command Palette): visibility is a
  direct user choice via toggle/shortcut, not derived from any other
  state. These are the only panels with their own explicit open/close
  affordance.
- **State-driven** (Pending Indicator, Toast): mounted and unmounted purely
  by an underlying state transition (job pending → idle; action fired →
  settled). No user interaction opens or closes these.
- **Session-driven** (Modifier-Gesture HUD): scoped to a single
  pointer-down-to-pointer-up interaction, full stop. Never persists past
  that, never opened any other way.

Panel writes are not special: every document- or job-touching panel
affordance dispatches through the same application action entry point the
hotkeys use (see [application-actions](./application-actions.md)) — a panel
button and a hotkey produce identical state. The Sprites Panel's opacity
sliders additionally run application-owned draft sessions, described
under that panel below.

## Generation Panel

Tied to the Generate tool (toolbox button, `g`): visible exactly while the
tool is active, hidden as soon as the user switches tool, no pin. Anchored
bottom-center, one band tall with nothing behind a disclosure. With nothing
selected the panel holds only a highlighted line asking for a sprite, like
the other tools' waiting panels. Clicking a sprite selects it and brings up
the full form; dragging with nothing selected, over an existing sprite or empty canvas, places a new
empty sprite over the dragged rect, selects it, and keeps the Generate tool
active. With a selection, drags are the select tool's, except in Replace mode, where they draw the area.

The band reads as one horizontal strip, kept low by placing controls side
by side rather than in extra rows: the prompt textarea (auto-growing from 3
to 6 rows, at a fixed width) as the primary element in the middle, so extra
controls widen the panel instead of narrowing the prompt. On its left the
model picker (with a Models… jump into the dialog) spans the top and takes
whatever width the controls below it need; below it sit the segmented mode
switch (Generate, Refine, Replace, Blend, Expand — the only place the mode
is named; [redraw modes](./redraw-modes.md)) with its cells stacked
vertically, then a column of labeled number inputs: effort (step count in
every mode; blank is auto, shown as the placeholder: the remaining steps at
the retain start in Refine, the whole schedule otherwise), and in Refine
retain % (share of the source kept at the denoise start; default 70) and
padding. With exactly one sprite selected a further column holds the
change mask's band controls in Refine: Grow and Fade sliders, a Protect
interior switch (revealing Edge), and the Extend to fit band toggle when
the band is cut off at the rect
([redraw change mask](./redraw-change-mask.md)). Blend's recipe is fixed, so
it shows none of these. Replace shows its area's controls there and has two
submit buttons, Patch and Replace ([Replace area](./replace-area.md)). Expand shows in the band column's
place its frame readout (size, length added or cropped per side, the new
area's detail) and a Reset frame button; its hint line guides while the frame
adds no area and warns of a soft or cramped result ([Expand](./expand.md#the-panel)).
Hidden fields and the band column
keep their space, so switching modes or starting a redraw never moves the
mode cells or resizes the panel. The mode is remembered; selecting a
generated sprite restores the mode and parameters it was made with. On the
right the seed mode/seed pair, the describe and mic prompt tools beside the
accent submit button, and the token-count line stack. Refine adds an
Auto-color switch (off by default, remembered with the other
parameters; restores the source's light and colour after the redraw) in
the tools row under the seed pair on the right, so all modes share one panel and one set of
parameters. An empty prompt is valid: the job runs, and the prompt field flashes once as it starts. Below Auto-color, two sliders set the [ControlNet](../backend/refine-controlnet.md) that holds the
picture's shapes in place: its strength (default 50 %) and Active for, the
share of the steps it runs in (default 0). It is used only when both are above
0; submitting then offers to enable its model if that is missing. The single submit button is mode-neutral at rest. A shield icon beside the ✨/🎙 prompt tools shows SFW mode (filled while on,
muted while off); its tooltip explains the current state. It is an indicator
only — the switch lives in the burger menu. Those tools sit in one row above
the submit button, left of the Auto-color switch, and the submit button spans
the full width of the right column. Pointing at the Refine controls or
changing one tints the change mask on the canvas; in Replace and Blend, pointing at the panel
tints theirs with the crop's dashed outline; Expand draws its frame with handles and tints the new area. A blocker line (the reason submit is disabled: the setup check,
with a jump into the menu's Backend section, or why the redraw cannot run) sits below the band. The busy submit button names the
running job and its step ("Refining… 3 / 8"), or "Cancelling…"; the describe button shows a
spinner while it runs. The sprite carries the [progress indicator](./job-effects.md#progress).

Eligibility: visible whenever at least one sprite is selected. Generate,
Replace, Blend and Expand need exactly one target; with a multi-selection only
Refine submits (selection-bbox redraw). The panel disappears when the target is
deselected and cannot be pinned.

## Sprites Panel

Hidden until the user selects a sprite, then tracks the selection: visible
while the selection is non-empty, gone once it empties. Pinning it
(persisted) keeps it always visible, independent of tool/selection changes
— scanning and reordering many sprites is its whole purpose, so the pin
lets heavy users opt out of the auto-hide. Each row carries a 40×40
thumbnail of the sprite's composite raster, aspect-fit into the square.
The thumbnail refreshes lazily (debounced redraw rather than per-frame),
triggered by the write funnel's by-identity surface swaps, and shows the
sprite's opacity and effects. Each row's appearance buttons — opacity,
exposure, contrast, saturation, hue, blur — open one slider at a time inside
the row's card and edit the whole selection when the row is selected (see
[sprite effects](./sprite-effects.md#sprites-panel)). Every appearance
slider shares one draft-session pattern: pointer-down captures the
pre-gesture value of each target sprite, input events preview into the
live document with no history, pointer-up commits one history entry from
the captured values, and pointer-cancel, Escape, or unmount without commit
restores the before values with no entry. A keyboard adjustment commits
through the same pattern via its `change` event; a gesture that changed
nothing commits nothing. Group organization, drag-and-drop semantics, and
group visibility are specified in [groups](./groups.md).

## Persistence of UI state

Only the Document (sprites + canvas settings, pan/zoom included) is saved
to the project file. UI chrome state is a separate, lighter-weight
concern:

- **Persisted across sessions** (localStorage, not the project file):
  Floating Toolbox screen position, whether the Sprites Panel is pinned,
  last-used brush settings, last-used generation params, SFW mode (a UI
  preference, never saved in the project file, so a shared project cannot
  carry it).
- **Session-only, reset on reload**: which sprite is selected, mask view
  toggle, active tool (a loaded document starts with select, an empty one with empty sprite).
- **Never persisted**: Modifier-Gesture HUD state, eyedropper hold-gesture
  state (it lives exactly as long as the key is down), Toast contents,
  Pending Indicator state (derived live from the in-flight job, not stored
  independently).

## Decisions

- **Generation Panel**: tied to the Generate tool,
  anchored bottom-center, one band tall. The setup-check blocker line sits
  below the band.
- **Mask View**: tints the hovered target's mask — the sprite a stroke
  would land on — not the selection, since painting never selects and the
  hovered target is what the cursor ring already resolves.
- **Floating Toolbox**: no collapsed state — always expanded.
- **Sprites Panel vs. Generation Panel**: not mutually exclusive. They're
  pinned to different edges (right / bottom, see `ux-layout.md`) based on
  their natural content shape, so they don't compete for the same space
  and don't need a minimize-the-other mechanic.

## Burger menu

The menu lists New project, then the **Projects folder** row, which shows
the connected folder (or that none is connected), opens the project browser,
and offers Disconnect
([projects folder](./projects-folder.md#burger-menu-entries)), then the
other file actions — Upload project…, Save project (a dot marks changes not
yet saved to the project's file), Download PNG — and **Keyboard
shortcuts…**, which opens the shortcuts dialog
([hotkeys](./hotkeys.md#the-shortcuts-dialog)). Below a separator follow
the Safe mode row and a **Backend** row (status glyph and a
short summary) that expands in place into the setup check: backend
reachable, checkpoint installed, support assets, size contract, each with
Retry / Open Models, plus "Re-check everything". Expanded, the menu widens
and scrolls within the viewport. Opening the menu re-checks in the
background.

- **Marker**: red dot on the button while a blocking requirement is unmet
  (backend unreachable, checkpoint or DMD2 LoRA missing or downloading);
  amber for non-blocking warnings; none otherwise.
- **Autosave notice**: until the menu was closed once, it explains that
  projects autosave in this browser for this address only.
- **Opening**: the menu never opens on page load. A failed job only shows its toast and
  re-checks. The Generation Panel's blocker line and a blocked submit open
  the section.
- **Dismiss**: outside click or Esc. Clicks inside the Models dialog do not
  count as outside, and Esc goes to the dialog first.
- **Layer**: its own layer above floating panels, below the Models dialog
  and the confirm modal.

### Safe mode

A **Safe mode** row sits above the Backend row: a switch (on by default) and
a second line showing the detector state — ready, downloading, or missing
with Retry. The switch, the agent bridge all
change the setting through the same application action. A change applies to
the next submission; a running job keeps the mode it started with. The setup
check lists the detector as its own requirement, blocking (red dot, submit
blocker line with a jump to the menu) only while the mode is on, so a user
who switched it off is never blocked by the asset. When SFW mode stops a
generation ([sfw-screening](../backend/sfw-screening.md)), the pending sprite
is removed and a prominent banner (not a toast) states that SFW mode stopped
it and points to the Safe mode row; it stays until dismissed and offers no
bypass.
