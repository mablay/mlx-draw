# MLX Draw — Glossary

One concept carries one user-facing word; one user-facing word carries one
concept. User-facing and code vocabulary match — the document's raster
element is called **sprite** in identifiers, serialized keys, UI copy, and
these definitions. Definitions are self-contained and describe current
behavior; vocabulary for unimplemented features is not defined here.

---

## Document & sprites

- **Document** (aka project) — the top-level saveable unit: an ordered list
  of sprites plus canvas settings. Serialized into the project file.
- **Sprite** — one raster item in the document's sprite list: a
  content/mask/composite triplet, a transform, opacity, visibility, status,
  and provenance. Position in the list is the sprite's z-order.
- **content** — a sprite's RGBA pixel surface; the paint brush, imports,
  and generation results fill it. The **eraser** (the brush's Erase mode)
  removes pixels from it for good, unlike a mask hide.
- **mask** (reveal mask) — a sprite's real-alpha reveal surface. The mask
  brush reveals (white into alpha) or hides (destination-out) through it;
  hiding keeps the content stored. Never a segmentation result.
- **composite** — a sprite's cached render result: content drawn through its
  reveal mask. What live rendering and export read.
- **triplet** — a sprite's three same-resolution surfaces (content, mask,
  composite) taken together. Construction builds a fresh triplet in one
  step (factory default: opaque mask, composite pre-composited) and
  assembles the sprite from it in one step; afterwards live mutation
  flows exclusively through the write funnel.
- **write funnel** — the single mutation path for sprite pixels: surfaces are
  swapped by identity and the composite is recomputed/invalidated there,
  never via raw pixel writes at call sites.
- **transform** — position, scale, rotation in world space; non-destructive.
- **native resolution** — a sprite's own raster size (~1MP, less for
  small imports and cut-outs); never resized — generation results and imports
  are new sprites; a [quarter turn](frontend/canvas-operations.md#geometry-and-spaces) swaps its sides.
- **effective detail** — native pixels per world unit (inverse of the scale).
  A 1MP sprite across the canvas is a *region* sprite; on a face, *detail*.
- **provenance** — how a sprite originated: generation (mode, prompt, model,
  seed, parent), an entity-mask cut-out (its frame rect), or none
  (hand-painted / imported).
- **z-order** — the sprite list's order; one flat total order shared by
  rendering, the file format's frame order, and splice rules.
- **empty sprite** — a sprite whose composite is fully transparent,
  established by sampling: the runtime test reports a sprite empty when its
  composite carries no painted pixels at all. Nothing about emptiness is
  stored; the observation backs the `c` bake-clip hotkey and the flatten
  gating.
- **pending** — the transient busy state of a sprite with a generation job in
  flight; excluded from save and export.

## Canvas spaces

- **world (canvas) space** — the infinite, pannable/zoomable coordinate
  space all sprites live in.
- **local raster space** — a sprite's own pixel coordinates; world space maps
  into it through the sprite's inverse transform.
- **footprint** — the non-transparent pixel bounds of a sprite's composite,
  sampled at reduced resolution; tighter than the sprite's full raster rect.

## Selection

- **selection** — the currently selected sprites (handles, shared transform,
  panel highlighting).
- **multi-select transform** — transforming several selected sprites as one.
  Deliberately *not* "group transform" — "group" is reserved for the
  document primitive below.

## 3D Turn

- **3D Turn** — the tool that turns one sprite in depth over a transient
  mesh; applying renders the view into a new sprite that replaces the source
  ([3D Turn](./turn-3d.md)).
- **pivot** — the surface point a turn rotates about: the median surface
  point, or the point the user clicked.
- **perspective** — the camera's focal-length multiplier; the object is
  dollied so the pivot keeps its size and only the perspective changes.
- **stretch / holes** — how a depth jump renders: bridged by a rubber sheet,
  or left open. The stretched areas are what the user repairs afterwards.

## Magic mask

- **entity** — the semantic "thing in the picture" a user wants to mask
  (the person, not just the shirt); it may span several sprites. Design
  vocabulary — user-facing surfaces say Magic Mask.
- **frame** — the transient, fully transparent sprite a Magic Mask session
  places at the top of the stack; its world rect (drawn by dragging, or
  adopted from a single visible selected sprite at activation) is the
  session's frame. Excluded from persistence and every flatten/bounds
  pass; consumed when the session ends and never resurrected by undo.
- **Magic Mask** — the interactive entity-mask tool: place or adopt the
  frame → point prompts with a live mask overlay → apply an action that
  consumes the mask.
- **actions** — the consumers of the entity mask; none changes an
  existing sprite. **Remove** (Enter, `r`) fills the selection in a patch
  sprite; **Isolate** (`i`) adds a cut-out above the patch; **Copy** (`c`)
  makes one cut-out. Remove and Isolate first open the **grow step** (Grow
  and Fade sliders). The result (patch, or cut-out) ends up selected.
- **hole** — every pixel a removal's band touches: what the inpainting
  model fills. Its **fade** (full strength over the object, ramping out)
  blends the fill over the picture.
- **patch sprite** — the sprite holding a removal's fill, masked by the
  fade, above the source (on top for a dragged frame); the picture below
  is untouched.
- **scope** — the input one segmentation sees: every visible sprite below
  the frame in z-order, clipped to the frame's rect.
- **scope composite** — the transient ~1MP flatten of the scope; the
  segmentation input. Distinct from a sprite's own cached composite.
- **prompt set** — the prompts fed to the segmenter: points with
  positive/negative labels, re-applied from scratch on every refinement.
  Distinct from the generation prompt (text).
- **entity mask** — the transient soft mask a refinement returns, in scope
  composite space. Session state only: computed, applied by one action,
  gone — never stored on a sprite or a group.
- **source sprite** — the one sprite a Magic Mask session adopted; its
  actions' results take its space and land above it. A dragged frame has none.
- **cut-out** — Copy's (and Isolate's) sprite: the flattened picture in
  the source sprite's space, cropped to the mask's footprint, the soft mask
  as its reveal mask, directly above the source (on top for a dragged frame).

## Groups

- **group** — a named contiguous z-block of sprites (`id`, `name`, member
  ids in z-order, group visibility). No nesting, no own transform; members
  form one consecutive range in the sprite array, and one sprite belongs to
  at most one group. Serves panel organization, group-wide visibility,
  batch operations, and entity re-selection (a group scopes segmentation).
- **group membership** — a sprite's single owning group; membership changes
  only through explicit, undoable commands (group / ungroup / move between
  groups / delete), and every z-order reorder keeps the record's member
  order equal to the sprite array order.
- **group visibility** — a group's one render semantic: a sprite is
  *effectively visible* when its flag is on and its group is visible;
  hiding a group never changes member flags. Undoable.
- **sprite effects** — non-destructive exposure, contrast, saturation, hue,
  and blur, applied at render and bake time and stored as values.
- **selection-bbox redraw** — redraw of the combined world bounds of 2+ selected
  sprites, as if a fresh empty sprite covered them, at its own ~1MP size.
- **change mask** — how much each pixel of a single-sprite redraw may change:
  the source's mask with a **band** around its fully set region (**grow**,
  **fade**, and inward **edge** with **Protect interior**), times padding.
  **Extend to fit band** lets the next redraw cover a rect grown to fit it.

## Application boundaries

- **action** — a serializable, discriminated application intent: a stable
  action ID plus a plain-data payload (ids, numbers, transforms,
  generation parameters). The shared semantic entry point for hotkeys,
  panels, and pointer commit paths; the registry owns each action's
  availability and handler, and dispatch revalidates availability before
  running it.
- **dispatch** — resolving one action: availability revalidated against
  live state, the handler runs, and the outcome comes back structured
  (applied / no-op / rejected) instead of thrown. A synchronous document
  action has committed by the time the returned promise settles.
- **command** — the undo/redo unit: a forward (`exec`/`redo`) and a
  reverse (`undo`) effect on the document, pushed onto the single command
  stack. One gesture, one press, one drag = one command; no-op edits
  build none.
- **prepared command** — a command built directly by a raster-backed
  gesture (a brush stroke, a decoded image import, a Magic Mask cut-out)
  and committed to the same stack without an action payload, because its
  inputs are rasters rather than plain data.
- **selection policy** — the selection outcome a command declares for
  exec and undo, applied by the command stack after every transition
  rather than inside the command itself. Selection is not history.
- **agent bridge** — the development-only, versioned module that lets an
  automation driver list, validate, and dispatch actions, read a structured
  snapshot, capture pixels, and request a VLM description, all through the
  existing registry, stack, and renderer.
- **document revision** — a monotonic counter of committed document
  transitions within one page session. Selection and tool activity never
  move it; reloads reset it; it is an ordering aid, not a content hash.
- **job effect** — the asynchronous work around one generation submission
  (preparation, transport, previews, cancellation, terminal handling),
  owned by the effect runtime and started exactly once outside command
  execution. Commands own document transitions; effects never add
  history entries, and a settled replay never calls the transport again.

## Render stack

- **stage layers (z0–z4)** — the Konva layer stack inside the single Stage
  component: world content, on-canvas overlay (selection handles, ghosts),
  mask view, magic-mask overlay, brush cursor. All share the pan/zoom
  transform; decorative ones are non-listening.
- **DOM chrome (z5–z6)** — the floating Vue panels and transients above the
  Stage; screen-space, no relation to Konva coordinates.
- **Konva.Group** — a rendering node used for matrix math and composition
  inside the stage. Unrelated to document groups.

## Naming rules

1. User-facing and code vocabulary match.
2. One concept, one user-facing word; one user-facing word, one concept.
   Qualifiers disambiguate shared nouns: reveal mask vs entity mask,
   generation prompt vs prompt set, composite vs scope composite.
3. New code adopts glossary vocabulary in identifiers and UI copy.
4. The glossary describes current behavior only; contracts for
   unimplemented features are not given glossary terms.
