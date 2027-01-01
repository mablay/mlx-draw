# MLX Draw — Requirements

Scope for this maturity grade: **local dev-server app, single user, no auth.** The purpose-built MLX generation backend runs locally alongside the SPA; its configuration is covered by the backend docs.

This document describes observed current behavior only; features that do
not exist yet are not documented here as current.

## 1. Domain Model

<a id="domain-model"></a>

- **Document / Project**: top-level saveable unit. List of Sprites + canvas settings (pan, zoom, snapping, canvas frame). Persisted to IndexedDB; explicitly saved (button or ⌘/Ctrl+S); downloadable/uploadable as a project file (upload replaces current project).
- **Sprite**: an image stack (three same-resolution `RasterSurface` instances) with:
  - native resolution (generation results and imports are new sprites; only a [quarter turn](frontend/canvas-operations.md#geometry-and-spaces), which swaps width and height, and a [crop](frontend/crop.md) change it)
  - transform: position, scale, rotation (canvas/world space). Non-destructive.
  - **`content`** — RGBA pixels, the surface the brush paints into and erases from (Paint and Erase modes) and imports/generation results populate.
  - **`mask`** — real-alpha surface (RGB can be anything; white is the natural choice). The brush's mask modes reveal by painting white into mask alpha and hide by painting with destination-out to subtract mask alpha. Soft edges accumulate naturally in both directions.
  - **`composite`** — the result of compositing `content` through `mask`, recomputed in place at every mutation site via a single write-funnel and read by both live rendering (the Konva.Image bound to `composite.canvas`) and export. Cached explicitly invalidated via Konva `clearCache()` on the funnel, never relied on Vue reactivity — `composite` is a stable surface instance across mutations. One shared compositing primitive backs the funnel and every other content-through-mask path (deserialization, sprite construction, Magic Mask cut-outs and patches); its invariants are specified in [canvas-operations](frontend/canvas-operations.md#the-sprite-triplet-and-its-invariants).
  - **global opacity**: separate scalar, multiplies with composite alpha at render/export time. Independent of visibility toggle.
  - **effects**: non-destructive exposure, contrast, saturation, hue and blur, applied over the composite at render/export time and stored as values, never baked into the rasters ([sprite effects](frontend/sprite-effects.md)).
  - **text** (text boxes only): the editable text record its `content` is drawn from — text, font, size, colour, bold/italic and alignment. Pixel edits of the content wait until the text is rasterized; the mask stays editable ([text boxes](frontend/text-boxes.md)).
  - **visibility**: the sprite's own flag; a hidden group hides its members too without changing their flags ([groups](frontend/groups.md#group-visibility)).
  - **generation provenance**: prompt, model, seed (+ mode), parent sprite id. A Magic Mask cut-out records its frame's rectangle instead (`mode: "entityMask"`); a removal patch records the frame's rectangle and the grow and fade it was built with (`mode: "objectRemoval"`).
- **Emptiness**: a sprite is created fully transparent and an "empty sprite" is observed, not stored — the runtime test samples the sprite's composite and reports it empty when the composite carries no painted pixels at all. That sampled test backs the `c` bake-clip hotkey. A new sprite's native size targets ~1MP at the placed bbox's aspect ratio.
- A Sprite may originate from generation ([§3](#generation-behavior)) or be **hand-authored**: painted from scratch on a freshly-created transparent sprite, or imported.

- **Canvas**: infinite/scrollable world space; sprites at arbitrary transforms; zoom/pan, snapping/alignment guides, multi-select + group transform. Pan/zoom are persisted document state ([§2](#persistence)).

---

## 2. Persistence

<a id="persistence"></a>

- Autosave target: IndexedDB only (current project), written ~1.5 s after the last document mutation and flushed on tab hide/pagehide. No cloud/local-disk sync in this grade.
- Explicit save via button or ⌘/Ctrl+S.
- Download → `<name>.webp` project file; Upload (file picker, `.webp`) → destructive confirm → replaces current project; refused while a generation is in flight or being prepared (including a redraw's extract-encode window, before any sprite exists).
- **Pending sprites ([§3](#generation-behavior)) are excluded from save entirely** — only sprites in an idle state are serialized.
- **File format:** a still WebP with custom chunks (see [project-file-format](project-file-format.md)): the cover — the fitted flatten of the whole document, scaled to about one megapixel — is the file's only image, so every viewer shows the finished picture. Per-sprite `content`/`mask` rasters at native resolution follow in custom `CDPF` chunks that viewers skip, encoded at quality 1.0 (Chromium emits lossless VP8L, so round-trips are bit-exact there; alpha is exact regardless), and a final `CDPJ` chunk carries the format version and the JSON metadata (document + per-sprite name, transform, opacity, visibility, provenance; optional `groups`). Array order = z-order = raster chunk order: position is the only link between the two halves. IndexedDB stores the exact blob that Save downloads; startup restore and upload share its decode path.
- **Viewport state is persisted document state**: pan/zoom (and snapping/canvas frame) live in the document's canvas settings and round-trip through save/load.

---

## 3. Generation Behavior

<a id="generation-behavior"></a>

**General:** one generation at a time, app-wide. No queue, no retry logic. Expected duration 4–12s. Previews streamed from backend during generation are shown until the final higher fidelity image returns. Every generation creates a new sprite and leaves its source untouched.

**Pending-sprite lifecycle:**

1. On submission, a new Sprite is created immediately, status `pending`.
2. Its `content` surface is filled right away with a placeholder frame — the blurred, desaturated generation input: the source sprite's content for generate, and the flattened extract for redraw (single-sprite or selection-bbox). A transparent generation target (e.g. a freshly placed empty sprite) has a transparent placeholder, so a blank frame before the first real preview is possible in that case.
3. While pending, each streamed preview frame from the backend replaces the sprite's `content` in turn. These frames may be lower resolution than the final result; that's expected.
4. On completion, `content` is replaced once more with the final result and status flips to `idle`.
5. The sprite's id is stable across this entire sequence — placeholder, every preview, and the final result are all the same sprite, never a swap to a different id.
6. While pending: the sprite may only be subject to non destructive operations, sans delete, which also cancels the ongoing generation. Esc cancels it too: the unfinished sprite and its history entry are removed and the source is selected again. Editing content/alpha is disallowed during generation. All other sprites are fully editable throughout, unaffected.
7. Pending sprites are excluded from both save ([§2](#persistence)) and export ([§5](#export)).

**Insertion position for the new sprite:**

| Generation Mode      | Source        | Target     | Placement                                     |
| -------------------- | ------------- | ---------- | --------------------------------------------- |
| **generate**         | sprite        | new sprite | appended on top of the stack                  |
| **redraw** (1 sprite) | sprite       | new sprite | directly above its source (joining its group block) |
| **redraw** (2+ sprites, selection-bbox) | selection | new sprite | above the shared group's topmost member when all sources share one group, else on top of the stack |

### Generate

The user wants to generate a new image based on a prompt.

- Requires exactly one selected sprite; it is used to derive native resolution and transformation. The target may be a freshly-created transparent sprite (this is how a placed bbox becomes a generation target).
- On submission, a new pending sprite is created at the source sprite's transform, appended on top of the stack.
- Params: prompt, seed, model, effort (denoise step count, 1 to 12; default 4).
- While the user types the prompt, a rough [live preview](./frontend/live-preview.md) of the result shows over the source sprite. It never influences the result and can be switched off.

### Redraw

The user wants some part of the canvas redrawn. Fits well, if the user drafted or composed the intended part of the image crudely and wants the diffusion model to turn that into a high fidelity version. Masked areas are gradually retained.

- With one sprite selected: extract the flattened canvas composite clipped to the selected sprite's bounds, at 1MP. Only the change mask may change — the source's alpha mask with an optional band around its edge (grow, fade, a protected interior with an edge ramp), times padding; an empty change mask blocks the submission ([redraw change mask](./frontend/redraw-change-mask.md)). Output is a new sprite at the same transform whose mask is the source's alpha mask together with the band, placed directly above its source inside its group block.
- With 2+ sprites selected (selection-bbox redraw): the extract covers the selection's combined world bounds; the new pending sprite covers that bbox with an all-white mask (provenance parent null), joining the sources' group block only when they all share one, else landing on top of the stack.
- Params: prompt, seed, model, padding size (feathered mask retains borders), the change mask's band (single sprite only), retain % (share of the source kept at the denoise start; default 70), effort (denoise step count, 1 to 12; default 4). Raising effort at a high retain keeps the structure while adding detail.

**Submission, undo/redo, and deletion:**

- The submission's document transition (pending sprite creation) is an undoable command; the network submission and everything asynchronous around it is owned by the generation effect runtime and starts exactly once outside the command — command `exec`/`redo` never touch the network, so a settled redo replays the idle result with zero transport calls.
- Undoing an **active** submission removes the pending sprite, cancels the job, and is non-redoable (the whole redo branch is discarded); the active-job state clears only when the job reaches its terminal callback. Undo/redo after completion or failure replays the settled idle sprite and its captured pixels identically.
- Deleting a pending sprite (directly, or via a group delete) cancels its job; undo restores the sprite **idle** with its latest captured frame — a pending zombie is never resurrected and inference is never resumed.

## Prompt assistance

- Extract the flattened canvas composite within the selected sprite's bounds, at 1MP.
- VLM auto-describe (button): fills the prompt field from the extract. Esc cancels it and leaves the prompt as it was.
- Voice prompt (mic button): records a prompt utterance, transcribes it with the backend ASR model, and replaces the prompt field. Esc cancels a recording.
- Selecting a sprite can pull its stored provenance (prompt/seed/model) back into the generation form for editing/re-running.

---

## 4. Manual Editing

<a id="manual-editing"></a>

- Hotkeys named in these requirements are the defaults. The user can rebind, unbind and reset every hotkey in the Keyboard Shortcuts dialog (burger menu); the changes persist in the browser, and every tooltip and keycap shows the configured key ([hotkeys](frontend/hotkeys.md)).
- Brush operates in one of **four** explicit modes, all sharing the same underlying local-raster-plus-transform mechanism and the same size/hardness/opacity settings; the live `composite` is recomputed at stroke end:
  - **Paint** — writes the brush color into the sprite's `content` surface.
  - **Erase** (the eraser) — subtracts the `content` surface's own alpha (destination-out); the `mask` is untouched. The stroke's pixels are gone, and content painted on the spot later shows normally.
  - **Mask reveal** — writes white into the sprite's `mask` alpha, showing the content.
  - **Mask hide** — subtracts `mask` alpha (destination-out), hiding the content. The content stays stored and a reveal brings it back, but anything painted on the content at a hidden spot stays hidden too. Hide is non-destructive masking; Erase is the tool for removing strokes.
- **Brush settings — size, hardness, opacity:**
  - **Size** is defined **relative to the current paint target's own native/local raster dimensions**, not a fixed canvas/world unit or pixel count. A global unit breaks down for sprites that are visually tiny on canvas while still holding a large native resolution — any world-space brush small enough to dial in with a mouse would already cover most of that sprite's raster, making fine detail work impossible. Trade-off: the same size setting will not look the same visual size across different sprites.
  - **Hardness** controls edge falloff: 0 = fully soft radial gradient, 1 = hard edge.
  - **Hardness** shapes the edge, and one pass keeps the profile of a single dab, however slowly the pointer moves. Going over the same place again within a stroke builds the soft edge up a little; separate strokes build up more.
  - **Opacity** is a ceiling applied once per **stroke**, not per pass — a stroke going over itself never exceeds it. Achieved via an internal buffer that the stroke is drawn into at full strength; opacity is applied exactly once when compositing that buffer onto the real target, on pointer-up.
- Toolbox UI provides direct controls for size/hardness/opacity. Additionally, holding a modifier key and dragging adjusts one of these gesturally, with a live on-canvas brush-outline preview and **no painting** while the gesture is active. Exact modifier-key bindings are a UI-layer decision, not fixed here.
  - Gesture-vs-paint is decided once, at the start of a pointer-down interaction, based on whether a bound modifier was held at that instant — and is **not** re-evaluated for the rest of that interaction. Releasing the modifier mid-gesture must not cause painting to start before the next pointer-up; the following pointer-down re-evaluates fresh.
- Strokes must render smoothly and gap-free regardless of pointer speed: a stroke follows the straight lines between pointer positions in the target's own local raster space, independent of timer and animation frame, using the full resolution of available pointer input rather than one sample per frame.
- Each mode has a hotkey that also switches to the brush tool from any other tool: **"b"** Paint, **"x"** Erase, **"v"** Mask. "v" enters the mask in reveal; pressing it again while in a mask mode flips reveal ↔ hide. Soft edges accumulate naturally in every mode. The toolbox has a button for each of Paint, Erase and Mask; they all select the one brush tool in that mode. The Mask button behaves like "v": pressing it again flips reveal ↔ hide, and its icon shows the current direction. Tooltips name each button's hotkey.
- With exactly one selected sprite, hotkey **"f"** flattens it in place: the flattened canvas composite within the sprite's bounds is baked into its content at the sprite's own native resolution — everything currently visible in its footprint, overlapping neighbors and their opacities and effects included. The alpha mask is reset to fully opaque, the opacity scalar to 1 and the effects to neutral, so the sprite keeps the footprint's exact appearance but becomes a plain raster with no mask transparency. Group membership is kept. Undo restores the rasters, the opacity and the effects. Undoable. The same command, gated on an empty (fully transparent) composite via the `c` hotkey, composites the clip canvas space behind an empty sprite into it.
- With exactly one selected sprite, hotkey **"⇧D"** creates an empty sprite exactly over it: the same rect on the canvas (position, size, rotation, flip) at the ~1MP native size for its aspect, directly above it inside its group, and selected. This is the sketch-then-redraw workflow: sketch on the empty sprite, then redraw it — the redraw extract is the flattened canvas within its bounds, so the image and the sketch are redrawn together while both stay untouched. Undoable.
- **Magic Mask (entity segmentation):** the entity-mask tool runs one visible, refinable segmentation session over the flattened sprite stack — frame, point prompts, live mask, and three actions (Remove, the default, and Isolate, both with a grow step and filled by the LaMa inpainting model; Copy). Its full feature contract is specified in [magic-mask](magic-mask.md) and [object-removal](object-removal.md); requirements here do not restate it.
- **Text boxes:** the text tool (`k`) draws text boxes that stay editable in the Text panel — multi-line text, bundled font, size, colour, bold/italic, horizontal and vertical alignment — until rasterized. A box transforms like a sprite, its text wraps at the box width and is cut off at its edges. Its full feature contract is specified in [text boxes](frontend/text-boxes.md).
- **Crop:** the Crop tool cuts one selected sprite down to a rectangle laid out with handles; what is kept looks unchanged. Undoable ([Crop](frontend/crop.md)).
- **Liquify:** the Liquify tool warps one selected sprite in place, or the flattened picture inside a dragged rect into a new sprite on top, by moving the vertices of a grid with warp, bloat, pucker, twirl, smooth and restore brushes. Strokes undo inside the session; the apply is one undoable command. Its full feature contract is specified in [liquify](liquify.md).
- Color picker sampling from canvas.
- Multi-select + group transform, snapping/alignment guides, zoom/pan.
- **Undoable ordinary edits** (through the Sprites Panel): sprite opacity and effects (one completed slider gesture or one reset is one history entry, covering the whole selection when the edited row is selected — live preview during the drag is not, and cancelling the gesture restores the before values with no entry), sprite and group visibility toggles (one press, one entry), and z-order reorders (one panel drop or one `,`/`.` nudge press is one entry; the reorder keeps each group's member order synchronized with the sprite array). Sprite/group renames and viewport pan/zoom are deliberately non-undoable and never clear the redo branch.

---

## 5. Export

<a id="export"></a>

- **Canvas download (PNG)**: the flattened canvas composite, mask alpha, sprite opacity and effects applied, fitted to the content's union bounds — sprites outside the canvas frame are included and nothing is clipped. The picture is always rendered at about 1MP at the content's aspect, however large or small the content is in [world units](./frontend/scale-free-canvas.md). Hidden sprites, members of hidden groups, and pending sprites are excluded.
- **Individual sprite download (PNG)**: the sprite's own composite at native resolution with the sprite's opacity and effects applied (a blur halo past the raster's rect is clipped).
- Project file internal storage: WebP frames at quality 1.0 — Chromium emits lossless VP8L (bit-exact round-trip); the format also accepts lossy VP8+ALPH frames (see [§2](#persistence)). Project-file storage is separate from image export.

### Known implementation gaps (recorded, not intended)

- Per-sprite downloads are offered for hidden and pending rows as well: a hidden sprite exports as if visible, and a pending row exports its current placeholder/preview frame.
- The canvas and per-sprite downloads are PNG; WebP image export with a size dialog is a planned contract, not current behavior.
