# Magic Mask

Magic Mask isolates an entity — the semantic "thing in the picture" — from
everything else on the canvas. One tool runs one visible, refinable
segmentation session over a flattened snapshot of the sprite stack, inside a
box. Three actions consume the session's result, and none of them changes
an existing sprite: **Remove** fills the selection with a continuation of
the picture, in a new patch sprite; **Isolate** lifts the entity onto its
own sprite and fills the picture behind it; and **Copy** turns the
flattened picture inside the mask into one new sprite. The user frames a
region, points at what belongs to the entity (and what does not), watches
the selection update live, and only then decides.

## The session

Activating the tool can start the session two ways:

- **Adoption.** With exactly one visible, non-pending sprite selected, the
  session creates the transient frame at that sprite's world raster rect
  (rotation-aware, full raster bounds) and enters **aiming** directly — no
  drag. Any sprite (empty or not) can be adopted. It is the session's
  **source**: the sprite whose space and place in the stack the results
  take.
  Hidden, pending, or multi selections refuse with a toast and fall through
  to framing.
- **Drag framing.** With nothing selected, a click on a visible, settled
  sprite adopts it as above; the next drag pulls out the rectangle. Such a session has no source sprite.

Ending the drag (or the adoption) places the **frame** — a transient, fully
transparent sprite at the top of the stack — and the scope PNG encode is
pre-warmed, so the first prediction answers fast.

The frame defines the **scope**: everything visible below it in z-order,
clipped to the frame's rectangle, flattened into a single raster at about
one megapixel. Flattening is the point — the segmenter sees one natural,
complete picture with all overlaps and opacities resolved, rather than
per-sprite fragments. With adoption, the scope is the adopted sprite plus
everything else visible inside the rect; hiding layers is the control.

While the session is live the canvas dims outside the frame, and every
gesture happens inside it:

| State    | Meaning                              | Pointer                                               | Keys                                                                               |
| -------- | ------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| framing  | waiting for the frame drag           | drag places the frame, click adopts a sprite                                 | —                                                                                  |
| aiming   | frame placed, no points yet          | click adds a positive point, alt-click a negative one | esc cancels                                                                        |
| refining | at least one point, live mask shown  | same, plus a click near a marker removes that point   | tab cycles the selection size (one point), backspace removes the last point, enter/r open Remove, i opens Isolate, c applies Copy, esc cancels |
| removing | the grow step: Grow and Fade sliders shown, removal area tinted live | — | enter or the pending action's key applies, the other action's key switches to it, esc returns to refining |

After a cancel the tool stays armed — the session ends back in framing,
and the next drag starts a fresh one. Applying an action ends the session
and switches to the **select tool** with the result selected: Remove's
patch, or Isolate's or Copy's cut-out. While points are placed, only applying
or cancelling leaves the session.

## Pointing at the entity

The **prompt set** is the session's entire input: points, each either
positive (this belongs to the entity) or negative (this does not). Three
rules keep clicks intentional:

- **Painted pixels only.** A click maps into the flattened scope raster and
  must land on a painted pixel; clicks on transparent parts of the scope
  do nothing.
- **Markers are removal targets first.** A click within a small
  screen-space radius of a committed point's marker removes that point —
  it never adds another on top of it.
- **The newest intent wins.** One prediction runs at a time; a newer click
  supersedes the answer still on its way.

Every refinement re-applies the entire prompt set from scratch — the
segmenter holds no memory between requests — so any point can be removed
and the mask is always exactly what the current set produces. Removing the
last point returns the session to aiming with no mask.

## Choosing the selection size

A single click is ambiguous: a part, a sub-object, or the whole thing. The
backend answers a one-point set with three candidate masks, small to large,
and the session starts on the largest. While exactly one point is placed and
no prediction is running, tab steps through them (wrapping); the live mask
changes with no new request, and the panel hint shows the size ("2 / 3").
The choice belongs to the first point and is sent with every request, so it
carries forward as points are added: the mask refines rather than
re-decides. Removing later points back down to one restores the choice.

## Live preview and aim assist

Each answer arrives as a soft mask (a gentle ~2 px ramp at the entity
boundary) and is shown immediately as a green tint inside the frame. Once
the points rest briefly, the prompt set is requested again with real alpha
and the preview settles to a soft edge (hair wisps, fine outlines); a
stale answer is dropped, apply waits for a pending one, and a failed one
leaves the binary mask. Every prompt set produces a mask; a wrong selection
is corrected with a negative point or by removing a mistaken one.

## Actions: Remove, Isolate and Copy

Copy applies straight from refining with one keypress: the settled live
mask is the review. **Remove**, the default (Enter, or `r`), and
**Isolate** (`i`) add one step, the grow step, before they apply. Both are
described in full in [object removal](object-removal.md).

### Remove

Remove fills the selection with the picture's own continuation, computed
by an inpainting model on the backend. The grow step shows Grow and Fade
sliders (3 % each at first, remembered) and tints the area the fill will
cover, which reaches past the selection so that no rim of the object
survives. Enter, `r` or Apply runs the fill; Esc or Back returns to
refining with the points kept. The fill lands in a new **patch** sprite in
Copy's target space and placement, masked by the band's fade; the patch is
selected. Remove is unavailable until the model's weights are downloaded.

### Isolate

Isolate is Remove plus Copy in one undoable step: the patch, and Copy's
cut-out of the entity above it. The stack reads source, patch, cut-out,
and the cut-out is selected, so the entity can be moved while the picture
behind it is already whole. It shares Remove's grow step and availability.

### Copy

Copy keeps exactly what the user sees inside the mask as **one sprite**,
the cut-out. It is the flattened picture (every visible sprite below the frame)
rendered into a target sprite's local space, masked with the live mask
(intersected with the flattened alpha, so an empty adopted sprite still
cuts what shows through it) and cropped to the mask's footprint. It
carries the target's scale and rotation and full opacity, since the
flatten already applied every opacity.

- **Adopted session.** The target is the source sprite, at its native
  resolution, and the cut-out lands directly above it, inside its group;
  the source stays. Mask parts
  outside the source's own rect (the corners of a rotated sprite's frame)
  are dropped. The source's own opacity and effects are already in the
  flattened picture; the cut-out carries full opacity and neutral effects.
- **Dragged frame** (or a source deleted meanwhile). The target is the
  frame itself at ~1 MP; the cut-out lands on top of the stack.

No other sprite is touched. One undoable command selects the cut-out; undo
removes it and reselects the source. With nothing painted inside the mask, a toast says
so and the session stays live.

Provenance of a cut-out records the frame's rectangle, and a patch's adds
the grow and fade it was built with. The frame sprite itself is gone by
then, consumed by the command.

## Transience rules

The frame is a real sprite while the session lives — it participates in
hit-testing but not in the document's life: it is excluded from autosave,
save, export, and every flatten and bounds pass, never on the command
stack, and every ending (Esc, a tool switch without points, an action) removes it once.

## On-canvas communication

An overlay keeps the session readable without any dialog: dimming outside
the frame, the green live-mask tint inside it (in the grow step, the tint
of the area the fill will cover), green/red dots for the points, and a
cursor ring that turns red while alt arms a negative point.

## Keys and gestures

| Input     | Action                                                                  |
| --------- | ----------------------------------------------------------------------- |
| drag      | pull out the frame (framing, nothing selected); the session starts      |
| click     | positive point — or removes a marker's point when near one              |
| alt-click | negative point                                                          |
| tab       | cycle the selection size while exactly one point is placed              |
| backspace | remove the last point                                                   |
| enter     | Remove — open the grow step (refining), apply the pending action (removing) |
| r         | Remove — open the grow step (refining), apply or switch to it (removing) |
| i         | Isolate — open the grow step (refining), apply or switch to it (removing) |
| c         | Copy (refining)                                                         |
| esc       | back to refining (removing); otherwise cancel the session               |
| t         | switch to the Magic Mask tool                                           |

During a session the selection is empty, so selection-scoped shortcuts are
unavailable, and undo/redo are gated off until the session ends.
