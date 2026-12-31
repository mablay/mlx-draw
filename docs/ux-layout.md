# MLX Draw — UX Layout & Component Structure

Scope: floating layout and the canvas/overlay layering model; panel
lifecycles and UI-state persistence live in [panels](frontend/panels.md).
The canvas is edge-to-edge and always pannable/zoomable; everything else is
a floating overlay that can appear, disappear, or pin independently.

---

## 1. Layout Principles

<a id="layout-principles"></a>

- **Canvas owns the full viewport.** No fixed bar reserves space; pan/zoom
  is handled directly by the canvas via pointer/wheel gestures, which
  floating panels never intercept outside their own bounds.
- **Chrome is all floating overlay**, above the canvas, never pushing or
  resizing it.
- **Nothing blocks the canvas by default.** No modal dialogs for routine
  actions (generation, painting, panel toggling); modals are reserved for
  rare, destructive, one-off confirmations (e.g. replacing the project on
  upload).
- **The canvas itself communicates state where possible** — a pending
  sprite's blurred placeholder (requirements [§3](requirements.md#generation-behavior)) tells the user "this
  is generating.

---

## 2. Component Inventory

<a id="component-inventory"></a>

| Component                   | Kind                                       | Default state                                                             |
| --------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| Floating Toolbox            | persistent                                 | visible, expanded                                                         |
| Brush Settings Panel        | contextual (brush tool)                    | hidden until brush tool active                                            |
| Generation Panel            | contextual (sprite selected + mode)        | hidden until a generation-eligible target exists                          |
| Sprites Panel               | target-driven, pinnable                    | hidden                                                                    |
| Pending Ghost, Progress Indicator | on-canvas outline; screen-space bar beside the sprite | shown only while that sprite is `pending` (generating) |
| Magic Mask Overlay          | ephemeral, on-canvas, session-driven       | shown while a Magic Mask session is live (frame dimming, live mask tint, point markers, cursor polarity ring, in-flight ring) |
| 3D Turn Panel               | ephemeral, session-driven                  | shown while a [3D Turn](turn-3d.md) session is live; its pivot marker shares the z3 layer |
| Crop Panel, Crop Frame      | contextual (crop tool)                     | shown while the [Crop](frontend/crop.md) tool is active; the frame lies in the z1 layer |
| Modifier-Gesture HUD        | ephemeral, on-canvas                       | shown only during an active gesture                                       |
| Brush Cursor Ring, Live Preview | ephemeral, on-canvas                   | shown while the brush tool is active and the pointer is over a paintable sprite |
| Eyedropper Magnifier        | ephemeral, on-canvas, hold (`w`)           | shown while `w` is held with the brush tool active and the pointer is over the canvas |
| Mask View (rubylith)        | ephemeral, on-canvas, toggled (`m`)        | on by default with the brush tool in a mask mode; shown while on and the pointer is over a paintable sprite |
| Selection Handles           | ephemeral, on-canvas                       | shown only while ≥1 sprite is selected                                    |
| Command Palette / File Menu | persistent, user-toggled                   | hidden, opened via icon or shortcut                                       |
| Toast / Status Line         | ephemeral                                  | shown only to report a transient event (save complete, generation failed) |
| Project Browser, Project Name Dialog | modal, user-opened                | the browser from the menu or ⌘O; the name dialog on a first save into the [projects folder](frontend/projects-folder.md) |
| Destructive Confirm Modal   | modal, rare                                | shown only for irreversible actions with no visible undo path             |

---

## 3. User Needs → Component Map

<a id="user-needs"></a>

### Choose a tool (select, brush, empty sprite, entity mask)

**Floating Toolbox.** Always present and expanded — collapsing it isn't worth
the re-expansion cost on every use. It stays small: a short strip of icons.

### Configure the active brush (size, hardness, opacity, mode)

**Brush Settings Panel.** Appears the moment a brush-based tool becomes
active and disappears the moment the user switches to a non-brush tool.
Brush size is relative to the _target's_ raster. A mode row (Paint `b`,
Erase `x`, Mask `v`, plus Reveal | Hide while in Mask) shows the bound
mode; the color row is dimmed outside Paint.

### Adjust a brush property without committing a stroke

**Modifier-Gesture HUD.** Not a panel with a fixed position — it renders at
the pointer's screen location while a bound modifier is held, from
pointer-down to pointer-up. Its lifecycle is one pointer session, decided
once at pointer-down.

### See what a stroke will do before committing it

**Brush Cursor Ring and Live Preview.** With the brush active, a ring marks
the brush's true footprint on the target (white Paint, dashed white Erase,
rubylith reveal, dashed red hide; dashed = subtracting) and replaces the
cursor. The target is the hovered sprite, with a selection only ever a
selected one. It shows the [true result](frontend/brush-live-preview.md) of a
click, and while pressed of the stroke so far, in every paint mode.

### See what the alpha mask currently reveals

**Mask View.** A full-canvas rubylith tint of the target's mask, tinted where
it reveals and clear where it hides, [following hover and
stroke](frontend/brush-live-preview.md) live. It turns on whenever the brush enters a mask mode; `m`
toggles it, and flipping between reveal and hide keeps that choice.

### Define an empty sprite (bbox placement)

**Selection Handles**, rendered directly on the canvas at the bbox's
transform, from the moment the Empty Sprite tool places its sprite until it
is deselected; draggable/resizable in place.

### Mask an entity out of the stack (Magic Mask)

**Magic Mask Overlay.** A canvas drag places the frame — or activation
adopts it from a single visible, non-pending selected sprite — and the
session reads as one picture on the canvas: everything outside the frame
dims, committed points show as small green/red dots, the live entity mask
tints the frame interior green, and the cursor ring turns red while alt
arms a negative point. The session contract is [magic-mask](magic-mask.md).

### Submit a generation (text-to-image, redraw)

**Generation Panel.** Appears while the Generate tool is active.
Band layout and eligibility live in [panels](frontend/panels.md);
it cannot be pinned. Replace draws its [area](frontend/replace-area.md) on the canvas.

### Watch a generation in progress

**Pending Indicator**, attached to the pending sprite itself rather than a
global panel — only one job runs app-wide, so the sprite to watch is already
on the canvas showing live preview frames, gone when it flips to `idle`. It shows how far the job is ([job effects](frontend/job-effects.md#progress)).

### See/manage the sprite stack (visibility, opacity, z-order, delete)

**Sprites Panel.** Tracks the selection with pinning and composite
thumbnails; lifecycle in [panels](frontend/panels.md), groups in
[groups](frontend/groups.md).

### Save, load, download, upload a project

**Command Palette / File Menu (burger menu).** Hidden by default, opened via a small persistent icon or `⌘/Ctrl+S`-class shortcuts; closes after a file action, on outside click, and on Esc. Its Projects folder row opens the project browser of the connected folder, where Save project writes each project back to its own file ([projects folder](frontend/projects-folder.md)). Its Safe mode row switches SFW screening ([panels](frontend/panels.md#safe-mode)); its Backend row expands the setup check ([panels](frontend/panels.md#burger-menu)); its Keyboard shortcuts row opens the shortcuts dialog ([hotkeys](frontend/hotkeys.md#the-shortcuts-dialog)), where every hotkey named in these documents can be rebound — the keys given are defaults. Replacing the project (new, upload, opening over unsaved changes) asks a **Destructive Confirm Modal** — irreversible and easy to trigger by mistake.
Success/error feedback is a **Toast / Status Line** near the point of action — auto-dismissing, never requiring a click. A running Save project shows its progress there as a status line with a progress bar ([projects folder](frontend/projects-folder.md#save-progress)).

### Sample a color from the canvas

**Eyedropper Magnifier.** With the brush tool active, holding `w` (by default) turns the
cursor into a magnifier — a circular zoomed preview of the composited
artwork under the pointer. A click while held writes that pixel into the
brush color pref (the Brush Settings Panel's swatch reflects it live). It
replaces the brush cursor ring while armed and disarms on keyup, tool
switch, or window blur; over empty canvas a click samples nothing.

---

## 4. Interaction & Layering Model

<a id="layering-model"></a>

Two component systems are stacked; which one owns which layer matters:

- **The Konva Stage is one Vue component** — a single leaf at the bottom of
  the page. Everything inside it (`z0`–`z4` below) is Konva's internal
  layering, invisible to Vue and unaffected by re-renders.
- **Everything else is Vue3 DOM on top of that one Stage component**
  (`z5`/`z6` below): panels that render through ordinary Vue/DOM, not
  Konva nodes.

**Inside the Konva Stage (internal Konva layers, not Vue components):**

- **z0 — canvas world layer**: sprites, pending placeholders/previews and
  the brush live preview. Pan/zoom is a transform on this layer (or the
  Stage itself).
- **z1 — on-canvas overlay layer**: selection handles and drag previews.
  Shares the pan/zoom transform but redraws independently of z0.
- **z2 — mask view layer**: the rubylith tint of the hovered target's
  alpha mask while the mask view is on ([§3](#user-needs)). Shares the pan/zoom
  transform; never a hit-test target.
- **z3 — magic-mask overlay layer**: the session overlay — frame dimming,
  the live entity-mask tint, point markers, the cursor polarity ring, the
  in-flight ring, the 3D Turn pivot marker. Never a hit-test target.
- **z4 — brush cursor layer**: the brush cursor ring. Never a hit-test
  target; ring updates redraw only this layer (the live preview, z0's).

Stage-level interaction patterns — hit-testing rules, vue-konva mount
timing, reactivity versus Konva redraws, in-layer compositing — live in
[konva-stage](konva-stage.md).

**Above the Stage (Vue3 components, ordinary DOM, `position: fixed`/
`absolute`, no relation to Konva's coordinate space):**

- **z4½ — [resolution map](frontend/resolution-map.md), generation progress**: below every panel, never take the pointer.
- **z5 — floating chrome**: Floating Toolbox, Brush Settings, Generation
  Panel, Sprites Panel. Screen-space, no pan/zoom.
- **z5½ — menu layer**: the burger menu, above all floating panels.
- **z6 — transient/modal**: Modifier-Gesture HUD, Eyedropper Magnifier,
  Toast, Models dialog, Keyboard Shortcuts dialog, Project Browser, Project Name Dialog, Destructive Confirm Modal. Always on top, above the
  menu layer; the HUD and Toast are
  non-blocking, the Confirm Modal captures all input.

**Hit-testing across the boundary**: pan/zoom gestures reach the Konva
Stage only when the pointer is _not_ over a z5/z6 DOM element's bounding
box — the Vue panels sit above the Stage element and capture pointer
events within their own bounds; no click both interacts with a panel and
pans underneath it.

**Panel placement near canvas edges**: floating panels default to
screen-anchored corners/edges, so they stay put regardless of pan/zoom and
never drift over active content; dragging a panel is a screen-space (DOM)
reposition, saved as a UI preference. Two panels are pre-assigned to
non-competing edges: the **Sprites Panel anchors right**, the **Generation
Panel anchors bottom-center** (prompt + submit need horizontal room).
