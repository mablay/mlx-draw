# Redraw change mask

This document describes Refine, the redraw that keeps the picture and
improves it. Replace and Blend build their own change mask from fixed
shapes ([redraw modes](./redraw-modes.md)), Expand from the area past the
picture ([Expand](./expand.md)).

A single-sprite redraw does not have to repaint the whole rect of the
sprite. Its **change mask** says how much each pixel may change: 1 means
"may change completely", 0 means "keep exactly", and values in between
allow a partial change. The user shapes it with a few controls in the
Generation Panel and sees it tinted on the canvas before submitting.

The mask starts from the sprite's own alpha mask, called the user's mask
below: a Magic Mask cut-out's outline, a brushed mask, or the whole rect of
a sprite without a shaped mask (such as an empty sprite placed for a
sketch-and-redraw). A multi-sprite redraw (the selection's combined bounds)
has no shaped mask and uses padding alone.

## The band

The change mask is built around the edge of the region where the user's
mask is **fully set**. Read from the inside out:

1. **Interior.** Included by default: it may change completely. With
   **Protect interior** on it is kept exactly, and only the edge band may
   change. Protecting suits blending an object into its surroundings;
   including suits an object that should take on the scene's light.
2. **Edge** (inward feather, only while the interior is protected): a ramp
   from 0 deep inside up to 1 at the object's edge, so the object's own
   rim can soften and match. It is tied to the real edge, so growing the
   band outwards never changes what is protected. Parts of the object
   narrower than twice the edge width have no protected interior at all.
3. **Grow:** a strip of full strength outside the edge. The pixels just
   outside a selection hold its problems — a rim of the object's own edge
   pixels, a halo of the old outline, the start of a shadow — and grow lets
   them change completely.
4. **Fade** (outward feather): a straight ramp from 1 down to 0, starting
   where grow ends, which fades the change into the untouched picture.

Widths are a percentage of the fully set region's **longer side**, so the
band follows the object's size rather than the size of the rect around it.
For a sprite without a shaped mask the object is the whole rect, and grow
and fade have nothing to reach.

Grow and fade start where the user's mask is fully set. A soft mask's own
fringe stays as painted, on top, and acts like a small extra fade. If the
user's mask is nowhere fully set, no band forms: the mask is used exactly as
painted, so a faint mask means a light redraw.

The defaults — no grow, no fade, interior included — leave a redraw exactly
as it is without a band.

## Padding and composition

Padding is the redraw's ramp along the inside of the rect's border: close to
0 at the border, rising to 1 at the padding width (a percentage of the
extract's shorter side), multiplied in the corners. It keeps the pixels at
the border so the redrawn area meets the canvas without a seam. It only acts
where the change mask reaches the border.

One rule combines the parts:

    change = extent × (1 − protected core) × padding

- **Extent** is the user's mask widened by grow and fade (the larger of the
  two at each pixel).
- **Protected core** is 1 deep inside the object and falls to 0 at the edge
  over the edge width; it counts only while the interior is protected.
- **Padding** multiplies last, so it can only take change away.

Distances are exact Euclidean distances between pixel centres, so the ramps
are straight and their widths mean what they say.

## Seeing the mask

The Generation Panel shows the band controls in its main strip, between the
redraw fields and the prompt, in redraw mode with exactly one idle sprite
selected: Grow and Fade sliders, the Protect interior switch (revealing an
Edge slider), and the Extend to fit band toggle when the band is cut off.

While the user changes a band or padding control, and for a moment after,
and while the pointer is over the redraw controls, the canvas tints the
change mask over the sprite (rotation and scale included). The tint is the
same mask the submission uses, computed on a reduced copy (longest side
about 256 pixels) so it follows the controls live.

The band settings are remembered with the other generation parameters and
recorded in the result's provenance; selecting a redraw result restores
them, as it restores its prompt and seed.

## Blocking an empty mask

A change mask that is zero everywhere would change nothing. The panel then
shows the reason in its blocker line and disables submit, and a redraw
dispatched any other way is refused with the same reason before anything is
sent. Settings that empty a mask include a protected interior with no edge
and no band, and padding that covers a small sprite.

## Extend to fit band

The rect stays as the user picked it: where the band reaches the rect's
border it is cut off there (and padding fades it out). A Copy cut-out is
cropped tightly to the object, so it leaves no room for an outer band.

When the band is cut off, the band controls offer **Extend to fit band**, a
toggle. Pressed, it lets the next redraw of that sprite work on a larger
rect: the sprite's rect grown by a transparent margin on the sides that
need it, exactly the band's outer width beyond the object plus a little
slack. The margins follow the band, so moving a slider afterwards keeps it
fitting, and the tint shows the larger rect.

The sprite itself never changes: its pixels, size and position stay as
they are, and nothing enters the undo history. Only the redraw uses the
larger rect. Its extract and its change mask cover it, so the generation
size follows it, and the result sprite takes that rect. The result is
therefore larger than the source and its origin moves outwards, while
every pixel of the source keeps its place on the canvas.

The extension lasts for one redraw. It ends when that redraw ends, whether
it completes, fails, is cancelled or is refused, and earlier if the sprite
stops being the redraw's target: another tool, generate mode, or a
different or empty selection. Pressing the toggle again also ends it. A
further try presses Extend again.

Automation asks for the same with the redraw action's `extend` option (see
[agent bridge](agent-bridge.md)); left out, the action follows the toggle.

## What the redraw does with the mask

- **The change mask decides when each place joins the redraw.** Full
  strength is redrawn from the first step, a partial value joins later and
  so changes less but stays sharp, and 0 never joins. The model only changes
  what the mask allows, which a protected interior requires: if the
  model regenerated everything and a mask only hid part of it, the object
  would still change. The mask travels with the submission as a PNG at the
  extract's size, with padding already applied.
- **Kept pixels come back exactly.** The model holds kept areas in its
  compressed internal form, which shifts pixels slightly when decoded. The
  backend pastes the result over the original pixels: fully down to half
  strength, then fading to nothing at 0, so a protected interior is exact
  (see the [generation pipeline](../backend/generation.md#masked-redraw-conditioning)).
- **A hard edge stays hard.** Only ramps the user makes (a soft brush,
  Fade, Edge, Padding) become gradual.
- **A sprite without a shaped mask needs no upload.** With the whole rect
  fully set and the interior included, the change mask is the padding
  alone, which the backend builds itself from the padding width.

## The result sprite

The result is the complete object: its visible area is the source's mask
together with the band (the larger alpha of the two at each pixel), and
pixels outside the change are the original's. Its rect is the source's, or
the larger rect of an extended redraw. Redrawing a cut-out with an outer
band therefore still gives one cut-out that can be moved as a piece, now
with a blended edge. With the default band the result keeps the
source's mask exactly.

## Auto-color

Auto-color restores the source's light and colour, area by area, after the
decode and before the result is pasted, so kept pixels stay exact and the band's
ramps blend the correction in (see [auto-color](../backend/auto-color.md)).
