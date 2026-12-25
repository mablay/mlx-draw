# Expand

**Expand** is the Generation Panel's fifth mode. It makes a sprite larger:
the existing picture is kept and the area past its edges is drawn anew from
the prompt, with the picture as context. It uses the backend's fixed
Replace recipe ([Replace](../backend/replace.md)) with a change mask of its
own; like Replace it starts from pure noise, so a blank effort runs the
whole fixed schedule. The busy label reads "Expanding…".

## The frame

The user lays out a **target frame**: the sprite's rect plus a
non-negative extension per side (left, top, right, bottom), in whole
pixels of the sprite's own raster. Any combination of sides goes in one
job. The frame lives in the sprite's own frame, so it turns and scales
with the sprite's transform. It never shrinks inside the sprite.

The frame is session state: not part of the document and not undoable. It
belongs to one sprite and is cleared as soon as the selection becomes
anything other than exactly that sprite. Switching tool or mode keeps it.

## Handles

With the Generate tool active, Expand selected and one idle sprite
selected, the selection's transform handles are hidden and the frame is
drawn instead: a one-pixel outline and eight square handles (four edges,
four corners), both constant on screen at every zoom, turned with the
sprite. Each handle shows a resize cursor turned with the sprite, and
catches the pointer a few pixels beyond its square.

Dragging a handle moves its sides by the pointer's travel since the press,
measured in sprite pixels and rounded; a side stops at the sprite's rect.
There is no snapping and no modifier. While dragging, a small label beside
the handle shows the frame size, the length added per side and the new
area's detail (see [the panel](#the-panel)), or why the frame cannot
render. Presses on the handles never reach the canvas; everywhere else the
tool behaves as in the other modes.

## Render geometry

The backend renders the frame at about one megapixel, with one uniform
scale (render pixels per sprite pixel), never stretched:

- the scale starts from one megapixel over the frame's area;
- when only one axis is extended, the scale is chosen so the other axis
  lands exactly on the 64-pixel render grid, with nothing to spare;
- each axis is rounded up to the 64-pixel grid; the surplus (under 64
  render pixels) goes only to that axis's extended sides, split in
  proportion to their extensions, so no new area opens on a side the user
  did not extend;
- when rounding up pushes the area more than half a grid step above one
  megapixel, the scale is lowered until it does not.

The rendered rect (frame plus surplus) is what the backend draws. The
result keeps the **window**: the whole render pixels the frame touches.
The fraction of a window pixel beyond the frame is cleared in the result's
mask, and the surplus is cut away.

A frame whose render would have a shorter side under 256 pixels (beyond
about 16:1) is refused as too narrow. Everything else is allowed.

## Context, hole and fill

The context is the **flattened scene** over the rendered rect, in the
sprite's frame, as for every redraw. Other sprites reaching into the new
area are picture: kept, and drawn around.

The **hole** is every render pixel whose flattened alpha is not fully set,
so a soft fringe or a transparent corner of a rotated picture counts as
hole and no transparency remains outside it. The hole is extended to every
8 × 8 pixel block it touches, because the sampler redraws in such blocks;
so the picture is redrawn at most 7 pixels in from its edge. The change
mask fades over 4 pixels at the hole's inner edge (the render's outer
border does not count as an edge) and is 0 everywhere else.

Transparent pixels would reach the model as black, and the model would
continue black. So the image sent never contains transparency: the
flattened scene is composited over a **row-mean fill**. Across the left
and right edges of the sprite's rect, each row takes the mean of its
outermost 32 known pixels, weighted by their alpha; across the top and
bottom edges of that wider band, each column the same way, so the corners
continue the side strips. The fill is blurred over 8 render pixels. Pixels
inside the sprite's rect that are not opaque (a cut-out's surroundings) get
the same blurred, weighted fill from their nearest known pixels.

## The result

The result sprite covers the window and is inserted directly above the
source, which is never touched; one undo removes it. Its content is the
render cut to the window. Its mask is the flattened alpha, fully set
wherever the change mask is above 0 (the backend has already blended the
fade once), and cleared beyond the frame. Over the picture outside the
hole it shows exactly the context, so hiding or deleting it leaves no
trace. Preview frames are cut to the window too. Cancellation, failure,
settlement and SFW mode work as for Replace
([redraw modes](./redraw-modes.md#the-result-sprite)).

Because the result spans the whole frame and the context is the flattened
scene, a second Expand on the result sees the source plus the first
extension: no merge and no multi-selection are needed. The result records
the extension with its prompt, model and seed; selecting it restores
Expand mode with a zero frame.

One large expansion gives better results than several small ones: every
step re-renders the whole frame at about one megapixel.

## Seeing the new area before submitting

While the frame is shown, the stage tints the hole a submission would send
inside the frame, following the frame live during a drag. The tint comes
from a reduced build (at most 256 pixels on the long side, a few
milliseconds per rebuild); the block extension shows as a thin tinted
fringe just inside the sprite's edge. There is no dashed outline: the
frame is the outline.

## The panel

Expand shows effort, seed and prompt; Retain, Padding, the band controls
and Auto-color are hidden and keep their space. In the band controls'
place the panel shows the **readout** and a **Reset frame** button
(disabled while the frame is zero):

- the frame size in sprite pixels (`1324 × 983`);
- the length added per side, in percent of the sprite's size on that axis
  (`left +15 %, right +15 %, bottom +44 %`);
- the new area's **detail**: render pixels per sprite pixel, capped at
  100 % (`new area at 90 % detail`). Below 100 % the new area is softer
  than the sprite.

The hint line under the band guides and warns, never blocking:

- with a zero frame: "Drag the frame's edges outward. Lay out the final
  frame in one go: one large expansion gives better results than several
  small ones." (in the panel this replaces the zero-frame reason below;
  submit stays disabled);
- detail below 50 %: the new area will be noticeably softer, a smaller
  frame keeps more detail;
- frame aspect beyond 3:1: long, narrow frames cramp the content,
  extending the other axis too helps.

Warnings show only while nothing blocks the submission. The prompt's
placeholder reads "describe what fills the new area…". The redraw hotkey
submits Expand while the mode is selected.

## Describe

Describe in Expand mode asks the vision model two closed questions about
the flattened sprite, one after the other, because a free description
names the sprite's subject and a named subject gets drawn again:

- the **medium**, exactly one of: photo; flat 2D vector illustration;
  cartoon illustration; anime illustration; 3D render; oil painting;
  watercolour painting; pencil drawing; pixel art;
- the **light**, exactly one of: soft natural daylight; bright direct
  sunlight; even studio light; warm indoor light; golden evening light;
  overcast light; night light; flat even light.

Each answer is matched against its list, ignoring case, surrounding space
and trailing punctuation; an answer not on the list is dropped. The prompt
becomes `<medium>, <light>, ` from the parts that matched, with the cursor
at the end, so the user continues with what fills the new area. When
neither matched, an information notice says so and the prompt is
unchanged.

## Availability

One rule serves the panel, the redraw action (hotkey, command palette,
agent bridge) and the bridge's action description. The first reason that
applies wins:

1. several sprites are selected;
2. the sprite is still rendering;
3. the Union ControlNet support asset is downloading or not available
   (submitting then opens the [feature dialog](models-dialog.md#features));
4. the frame adds no area ("Drag an edge of the frame outward");
5. the frame is too narrow to render;
6. the new area is already covered by the picture (other sprites fill
   it), so there is no hole.

The last reason comes from the reduced build; submission rebuilds at
render size and refuses with the same reason if the hole is empty there.

## Automation

The redraw action takes the `expand` variant and an optional `expand`
frame: a non-negative integer extension per side in sprite pixels. Left
out, the session frame for that sprite is used; a frame with any other
variant is refused. The [agent bridge](./agent-bridge.md) reports the
reasons above in its action description, and its snapshot holds the
session frame with its render plan (render size, scale, kept window) or
its refusal.
