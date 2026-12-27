# Object removal

Magic Mask's **Remove** takes the selected object out of the picture: the
selection is filled with a continuation of the picture around it, as if the
object had never been there. **Isolate** does the same and also lifts the
object onto its own sprite, so it can be moved, scaled or deleted while the
picture behind it is already whole. Both start from a Magic Mask selection
(see [Magic Mask](magic-mask.md)); this document covers what happens after
it. The Generation Panel's Patch uses the same fill on a freely drawn area
(see [Replace area](frontend/replace-area.md#patch)).

The fill comes from Big-LaMa, a dedicated inpainting network that runs on
the backend in well under a second (see
[inpainting](backend/inpainting.md)). It never invents a new object: when a
fill goes wrong, it goes wrong as a smear or a soft, slightly blurry patch.

## The grow step

A selection hugs its object. The pixels just outside it still hold the
object's own rim, the halo of its old outline and often the start of its
shadow, and the network copies whatever it can still see back into the
fill. A removal therefore always reaches past the selection, and the user
sees how far before applying.

Choosing Remove (Enter or `r`) or Isolate (`i`) in a refining session opens
the **grow step**. The panel's hint gives way to two sliders and the canvas
tints the area the fill will cover:

- **Grow** — a strip of full strength around the object, so its rim is
  replaced completely.
- **Fade** — a ramp past the grow strip from full strength down to nothing,
  which blends the fill into the untouched picture.

Both are a percentage of the object's longer side, 3 % each at first, and
both are remembered across sessions. They are the same band the redraw
uses, with the interior always included, because the object itself must
go (see
[the band](frontend/redraw-change-mask.md#the-band)). The tint is computed
at reduced resolution, so it follows the sliders live.

Enter, the pending action's own key, or Apply runs the fill. Pressing the
other action's key switches the pending action without applying. Esc or
Back returns to refining with the points kept. Clicks on the canvas do
nothing in this step.

When the band reaches the edge of the area being worked in (the adopted
sprite, or the dragged frame), it is cut off there and the hint says so,
suggesting a larger frame. The fill can only come from inside the session's
scope, so the band cannot be extended past it.

## The hole and the fade

One mask, built at full resolution when the fill is applied, decides two
things:

- **The hole** is what the network fills: every pixel the mask touches at
  all, the grow strip and the whole fade included. A soft selection's
  fringe stays inside the hole even where it reaches past the band, so no
  rim pixel is left for the network to copy.
- **The fade** is how the fill lands on the picture: at full strength over
  the object and the grow strip, ramping out across the fade, and not at
  all outside the hole. Pixels outside the hole are never changed.

## The crop

The network does not see the whole picture. It gets a crop around the hole:
the hole's box plus one and a half times the object's box on each side,
clamped to the area being worked in. Context beyond that made no visible
difference in testing, and the smaller crop keeps the fill fast. The crop
is taken from the flattened scope, so sprites below that showed through the
frame are part of what the fill continues. The backend scales very large
crops down for the run and the fill back up; the frontend always gets the
fill at the crop's own size.

## The patch sprite

The fill always goes into a new sprite, the **patch**. Its content is the
fill, its alpha mask is the fade, and it is cropped to the hole's box. It
carries the scale and rotation of the area it was made in, so it lands
exactly over the object:

- **Adopted session.** The patch is made in the source sprite's own space at
  its native resolution and lands directly above it, inside its group.
- **Dragged frame.** The patch is made in the frame's space at about one
  megapixel and lands on top of the stack.

Nothing underneath changes. Hiding the patch shows the original; deleting
it undoes the removal at any time. Because the patch is a separate sprite,
it no longer lines up if a sprite below it is moved later.

Its provenance records the frame's rectangle and the grow and fade it was
built with.

## Remove and Isolate

Both are one undoable command and end the session in the select tool.

- **Remove** creates the patch and selects it, so a redraw of the patch is
  one step away.
- **Isolate** creates the patch and, above it, Copy's cut-out of the object
  (the tight live mask, not the band). The stack reads source, patch,
  cut-out from the bottom, and the cut-out is selected, ready to move.

Undo removes the new sprites and reselects the source (or clears the
selection after a dragged frame). When nothing painted lies inside the
mask, a toast says so and the session stays live. When the fill fails, a
toast explains why and the grow step stays open, so the user can retry.

While the fill runs the hint reads "Removing…" and the panel's buttons are
disabled. Back or Esc abandons a fill in flight and its answer is dropped.

## Availability

Remove and Isolate need the LaMa weights, a support asset the backend
downloads at first start (see
[model management](backend/model-management.md)). Until they are ready,
both buttons and their keys are disabled, and the buttons' tooltip gives
the reason (the model is still downloading, or not available). Copy works
throughout. The models dialog lists the asset with the others.

The fill is not screened by the safe-for-work detector: it only continues
pixels that are already on the canvas.

## Shadows and reflections

The selection is the user's, and a removal is only as clean as the
selection. A shadow or reflection left outside it stays behind as a dark
smudge where the object stood. Two habits cover it:

- Add a positive point on the shadow while refining, so the selection
  includes it. The grow step's tint makes a missing shadow easy to spot.
- Remove twice: first the object, then the leftover shadow in a new
  session on the result.

## Hard cases: redraw the patch

Open water, busy repeating patterns and very large areas tend to come out
smeared. The patch is a sprite with a shaped mask (a fully set core inside
a fading edge), which is exactly what a single-sprite redraw works on:
select the patch (Remove already selects it) and redraw it with a prompt
for the texture. The object is already gone from the picture the redraw
starts from, so the redraw adds texture rather than bringing the object
back. The patch's band, Protect interior and the result's visible area work
as for any redraw (see
[redraw change mask](frontend/redraw-change-mask.md)).

## Blending an isolated object

Isolate's cut-out is cropped tightly to the object, so a redraw that should
blend its edge into the picture has no room for an outer band. The band
row then offers **Extend to fit band** (see
[extend to fit band](frontend/redraw-change-mask.md#extend-to-fit-band)),
which lets that redraw cover a larger rect while the cut-out itself stays
as it is. The patch below already holds a clean background for the blended
edge to sit on.

## Driving removal from automation

The agent bridge offers the same two actions as `object-remove` and
`object-isolate`. Each takes a sprite or a world rect, the prompt points in
world coordinates, and optional grow and fade values (the remembered
values otherwise), and runs the whole session headlessly: segmentation with
the soft matte, the fill and the same command. They are unavailable while
a Magic Mask, 3D Turn or Liquify session is live, while a generation or a
Patch runs,
and while the LaMa weights are not ready (see
[application actions](frontend/application-actions.md)).
