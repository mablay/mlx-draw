# Redraw modes

The Generation Panel has five modes. **Generate** draws a new picture from
the prompt. The other four are redraws of the selected sprite, each with
its own purpose:

| Mode        | What it does                                                                 | Fields besides prompt, seed, effort             |
| ----------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| **Refine**  | Keeps the picture and improves it: the redraw starts from the picture itself | Retain, Padding, the band controls, Auto-color  |
| **Replace** | Draws the sprite's mask area anew from pure noise, with the scene as context | none                                            |
| **Blend**   | Draws only a band along the edge of the sprite's mask anew                   | none                                            |
| **Expand**  | Makes the sprite larger: keeps the picture, draws the area past its edges    | none; a frame laid out on the canvas            |

Refine is described in the [redraw change mask](./redraw-change-mask.md)
document and Expand in the [Expand](./expand.md) document. This document
covers Replace and Blend, which share one path in the frontend and the
backend's fixed Replace recipe ([Replace](../backend/replace.md)).

## Choosing a mode

- **Replace** puts something new into a place: paint its shape in a
  sprite's mask (often an empty sprite over the scene) and describe it.
  It is also the way to exchange an object for another.
- **Blend** makes a pasted cut-out sit in the scene: its outline, a halo of
  the old background, hair against the new background. The inside of the
  cut-out is kept exactly.
- **Refine** changes what is there without starting over.
- **Expand** draws what lies beyond the picture's edges.

Blend cannot fix a cut-out whose colours or light clash with the scene: the
inside is kept, so the model draws a clean border around the wrong colour
and the edge gets sharper. Colour and brightness are matched with the
[sprite effects](./sprite-effects.md) first; Refine over the cut-out then
adapts its light, at the cost of drifting away from the original at a low
Retain.

## What Replace and Blend read

- **Pixels:** the flattened scene over the crop, like every redraw.
- **Area:** the sprite's **alpha mask**, never its content alpha. The user
  can extend or trim the area with the mask brush and see it with the mask
  view. Imported images carry their transparency in the alpha mask, so a
  cut-out from another application can be blended directly
  ([clipboard](./clipboard.md#pasting)).

## The change mask

The frontend builds the whole change mask and always uploads it; the
backend reads every pixel above 0 as part of one solid area drawn anew and
uses the value as the paste weight. Widths are percentages of the
selection box's longer side (the box of the mask pixels above 1 %),
measured at render size.

**Replace:** solid wherever the mask is above 1 % (a soft fringe counts as
solid, so no faint remnant of the old content survives), plus a margin of
1 %, at least 3 render pixels, fading linearly to 0 outward.

**Blend:** a band along the outline, made of the mask's soft fringe, a
0.5 % strip into the fully set core and a 3 % ring outside the outline,
plus a 1 % fade (at least 3 render pixels) on both sides. Strip and ring
together are at least 16 render pixels wide, because the sampler redraws
the mask in 8 × 8 pixel blocks. Beyond the inward fade the core has weight
0 and comes back exactly.

## The crop

The crop is what the backend renders, in the sprite's own frame, so
rotation and scale come from the sprite's transform:

- the shape's box (the selection box grown by the shape's outer reach) plus
  half its size on each side;
- the shorter side widened until the aspect is between 1:2 and 2:1;
- rendered at about one megapixel by the size contract.

It may be smaller than the sprite (a small blob on a large empty sprite) or
reach past it.

**The crop stays inside the existing picture.** Context past the scene
would arrive as black, and the model continues black: a band reaching past
the scene edge paints black there. So:

- The crop is clipped to the exact bounds of every visible sprite that
  shows any pixels (an empty sprite's rect is no picture), taken in the
  source's frame.
- When clipping leaves a side longer than the aspect bound allows, that
  side shrinks around the shape, never cutting into it.
- The change mask is cleared wherever the flattened picture is fully
  transparent (a scene that does not fill its bounds, a rotated sprite).

With no picture at all, neither applies, and Replace draws into empty
space.

A large cut-out gets a crop up to twice its size per side; the one
megapixel is then spread over more area, so the redrawn band has less
detail than the scene.

## The result sprite

The result covers the crop and is inserted directly above the source,
which is never touched. Its mask is the source's mask, raised to fully set
wherever the change mask is above 0, so the backend's own blend is not
applied a second time. Where the change mask is 0 the result shows exactly
the extract, so it can be hidden or deleted without a trace. Undo,
cancellation, failure and settlement work as for Refine; the busy labels
read "Replacing…" and "Blending…".

A blank effort runs the whole fixed schedule, since Replace and Blend start
from pure noise. Selecting a result restores the mode and parameters it was
made with.

## Seeing the change before submitting

While the Generate tool is in Replace or Blend mode with one idle sprite
selected, the stage tints exactly the change mask a submission would send
and outlines the crop with a dashed line. No gesture is needed, because no
control shapes the mask: a mask edit, another sprite, a mode switch, or a
change of the picture around the sprite updates it. The tint is built on a
reduced copy, a few milliseconds per rebuild.

## Availability

Replace and Blend share one rule, read by the panel, the redraw action
(hotkey, command palette, agent bridge) and the bridge's action
description, so every path refuses with the same reason. The first reason
that applies wins:

1. several sprites are selected;
2. the sprite is still rendering;
3. the Union ControlNet support asset is downloading or not available
   (Generate and Refine never wait for it); submitting then opens the
   [feature dialog](models-dialog.md#features);
4. the mask is empty;
5. Blend only: the mask is fully set everywhere, so it has no edge;
6. Blend only: nothing visible lies beneath the band's area.

The panel shows the reason in its blocker line and disables submit; the
Blend cell itself is disabled, with the reason as its tooltip, for the two
Blend-only reasons. A refused hotkey or palette command does nothing and
shows no notice; the panel already says why. Replace on a fully set mask
redraws the whole rect: allowed, with a hint towards painting a shape.

## Automation

The redraw action takes a `variant` (`refine`, `replace`, `blend` or
`expand`; Expand is described in its [own document](./expand.md#automation)).
Left out, it follows the panel's mode, Refine while the panel shows
Generate, as the redraw hotkey does. Replace and Blend take exactly one
sprite and no `extend`. The [agent bridge](./agent-bridge.md) reports the
unavailability reason and the panel mode.
