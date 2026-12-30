# Redraw modes

The Generation Panel has five modes. **Generate** draws a new picture from
the prompt. The other four are redraws of the selected sprite, each with
its own purpose:

| Mode        | What it does                                                                 | Fields besides prompt, seed, effort             |
| ----------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| **Refine**  | Keeps the picture and improves it: the redraw starts from the picture itself | Retain, Padding, the band controls, Auto-color, Hold layout |
| **Replace** | Draws a selected area anew from pure noise, with the scene as context        | the area's controls                             |
| **Blend**   | Draws only a band along the edge of the sprite's mask anew                   | none                                            |
| **Expand**  | Makes the sprite larger: keeps the picture, draws the area past its edges    | none; a frame laid out on the canvas            |

Refine is described in the [redraw change mask](./redraw-change-mask.md)
document and Expand in the [Expand](./expand.md) document. This document
covers Replace and Blend, which share one path in the frontend and the
backend's fixed Replace recipe ([Replace](../backend/replace.md)).

## Choosing a mode

- **Replace** puts something new into a place: select an area with the
  brush or by picking objects ([Replace area](./replace-area.md)) and
  describe it. It is also the way to exchange an object for another. Its
  Patch button fills the area without a prompt.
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

## Hold layout

A switch of Refine, off by default and remembered. It chooses between two
ways to redraw, each with its own slider in the same place:

| | Off | On |
|---|---|---|
| Slider | **Retain**, 0 to 99 %: how much of the source is visible when the redraw starts | **Layout guide** (ControlNet, `end_at`), 1 to all steps: how many steps, from the first one on, the [ControlNet](../backend/refine-controlnet.md) shows the model the source |
| Start | set by Retain | fixed at Retain 30 % |
| ControlNet | not used | strength 50 % |

Off, a higher Retain keeps more of the source but draws less new detail. A
low one may move shapes, which can repair a broken layout. On, detail is
always drawn anew, and the Layout guide only decides how closely shapes
follow the source: in all steps they stay in place, faults included; fewer
leave the last steps free to redesign details. The switch's tooltip names the
fixed start and strength.

Each slider remembers its own value (default 70 %). The guide is remembered as
a share of the steps, so 2 / 4 becomes 4 / 8 when Effort doubles. A result
records which way it was made, and selecting it restores the switch and that
slider's value.

The ControlNet is the model Replace uses. While it is not downloaded,
turning the switch on opens the [feature dialog](models-dialog.md#features)
and the switch stays off. With it, a step takes longer and the job needs
more memory.

## What Replace and Blend read

- **Pixels:** the flattened scene over the crop, like every redraw.
- **Replace's area:** the selected [area](./replace-area.md#the-area), kept
  apart from the alpha mask.
- **Blend's area:** the sprite's **alpha mask**, never its content alpha. The
  user can extend or trim it with the mask brush and see it with the mask
  view. Imported images carry their transparency in the alpha mask, so a
  cut-out from another application can be blended directly
  ([clipboard](./clipboard.md#pasting)).

## The change mask

The frontend builds the whole change mask and always uploads it; the
backend reads every pixel above 0 as part of one solid area drawn anew and
uses the value as the paste weight. Widths are percentages of the
selection box's longer side (the box of the selected pixels above 1 %),
measured at render size.

**Replace:** solid wherever the area is above 1 % (a soft fringe counts as
solid, so no faint remnant of the old content survives), plus a margin of
1 %, at least 3 render pixels, fading linearly to 0 outward. A
[strip](../backend/replace.md#the-strip) of 64 render pixels of kept
picture around it joins the redraw late, so the area's edge leaves no seam
and content may reach a little past it. The strip is cleared wherever the
picture is not fully opaque, and absent when there is no picture at all.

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
which is never touched. Its mask is fully set wherever the change mask is
above 0, and over Replace's strip, so the backend's own blend is not
applied a second time. Elsewhere a Replace result is transparent: it is a
patch that can be moved or hidden alone. Moved, it carries the strip's
surroundings along; Magic Mask cuts out the object alone. A Blend result keeps the source's mask there and shows exactly the
extract. Undo,
cancellation, failure and settlement work as for Refine; the busy labels
read "Replacing…" and "Blending…".

Replace and Blend start from pure noise. Selecting a result restores the mode and parameters it was
made with.

## Seeing the change before submitting

While the pointer is over the panel in Replace or Blend mode with one idle
sprite selected, the stage tints exactly the change mask a submission would
send, with Replace's strip fainter beside it, and outlines the crop with a
dashed line. Off the panel neither shows, so
a result can be inspected; Replace then tints only the area as drawn
([what the canvas shows](./replace-area.md#what-the-canvas-shows)). The tint
is built on a reduced copy, a few milliseconds per rebuild.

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
4. Replace: no area is selected; Blend: the mask is empty;
5. Blend only: the mask is fully set everywhere, so it has no edge;
6. Blend only: nothing visible lies beneath the band's area.

The panel shows the reason in its blocker line and disables submit; the
Blend cell itself is disabled, with the reason as its tooltip, for the two
Blend-only reasons. A refused hotkey or palette command does nothing and
shows no notice; the panel already says why. A missing area is a starting
point, not a fault: the hint line asks for one instead.

## Automation

The redraw action takes a `variant` (`refine`, `replace`, `blend` or
`expand`; Expand is described in its [own document](./expand.md#automation)).
Left out, it follows the panel's mode, Refine while the panel shows
Generate, as the redraw hotkey does. Replace and Blend take exactly one
sprite and no `extend`. The [agent bridge](./agent-bridge.md) reports the
unavailability reason and the panel mode.
