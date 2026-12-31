# Brush Live Preview

While the brush hovers a sprite, the sprite shows how it would look after a
click at the pointer. While a stroke runs, it shows how the sprite will look
after release. This holds for every paint mode: paint lands under the mask
exactly like a real stroke, erase and mask hide make the sprite see-through
so whatever lies beneath shows, and mask reveal brings hidden content back.
The cursor ring still marks the brush footprint on top.

## Replacing the sprite's picture

Erase and hide remove pixels, and nothing drawn on top of a sprite can take
pixels away. So the preview does not sit in an overlay: it is a transient
view of the sprite. The sprite's node shows a preview picture instead of
its composite, inside the same group, transform and opacity — the mechanism
Liquify and 3D Turn use for their live views. Sprites stacked above still
cover it, and hit testing is unchanged.

The preview never writes the document. The sprite's content, mask and
composite stay untouched until a stroke commits through the ordinary write
funnel, so export, flattening, captures and undo never see preview pixels.
While the eyedropper is armed, the preview is cleared so the eyedropper
samples the real picture.

## Which sprite the brush paints

With nothing selected, the brush paints the sprite under the pointer. With a
selection, sprites that are not selected are never painted, even where they
lie in front: the brush paints the topmost selected sprite whose area
contains the pointer. Beside all of them, the brush still paints the
selected sprite when exactly one is selected, so a stroke may start next to
it and run up to its edge; the stroke is clipped to the sprite. With several
selected sprites and the pointer beside all of them, a press paints nothing.
The brush never changes the selection.

## Hover and stroke

The brush cursor layer reports the hover: the sprite a pointerdown would
paint on (resolved by the same rule as a stroke's target), the pointer in that
sprite's local raster space, and the current mode, settings and color. The
brush engine reports a running stroke. A running stroke wins over the hover;
when the stroke ends, the latest hover shows again on the committed result.

## One stroke-composite operation

A stroke commit applies its effect — the stroke's own picture, at
full strength — to the content or to the mask at the stroke opacity:
adding directions (paint, reveal) source-over, subtracting directions
(erase, hide) destination-out. The preview applies its effect through the
same operation and then keeps content through mask like the compositing
primitive described in
[canvas operations](canvas-operations.md#the-sprite-triplet-and-its-invariants).
A hover effect is one dab: exactly what a click would place. A stroke effect
is the stroke from the press point to the pointer's latest position, so the
visible stroke always reaches the pointer and the preview is what a release
commits. The first dab appears the moment the pointer goes down, without
waiting for the next frame.

## The shape of a stroke

One pass of a stroke has the cross-section of a single dab. Every pixel remembers how near
the pointer's path has come to it, and the brush profile turns that distance
into strength: full up to the hardness share of the radius, then falling
linearly to nothing at the edge. The falloff is at least one pixel wide, so
hard edges are smooth.

Overlapping dabs would instead add up and make a soft stroke much wider than
its dab. How slowly the pointer moves, and where it rests, makes no
difference.

Going over the same place again within one stroke builds the soft falloff up a
little. Each pixel also sums how much of the brush has passed over it, measured
by path length. What exceeds a single straight pass raises its strength towards
full, less than a separate stroke would, and never beyond the brush's edge or
the stroke opacity. A fully hard brush has nothing to build up. Paint, erase,
reveal and hide all share this shape.

## Dirty rectangles

The preview picture starts as the sprite's composite and is only
recomputed inside the rectangle that changed: the dab's old and new
footprint, plus the area a stroke changed since the last frame. Inside that
rectangle, the content (and for mask modes the mask, into the mask picture)
is copied, the effect applied, and content kept through mask — three to four
brush-sized draws, independent of the sprite's size. Renders are coalesced
to one per animation frame. On a 1000 × 1000 sprite, a frame with a brush
as large as the sprite takes a few milliseconds; typical brushes take well
under one.

## Byte-identical to the commit

Plain rectangle copies are exact. Blending draws are not: drawing part of
an image at an opacity rounds differently from drawing the whole image. So
every blending draw in the preview is a whole-image draw at an integer
offset, limited by a clip to the dirty rectangle — the same draws the commit
makes. Releasing a stroke therefore changes no pixel on screen.

## One preview at a time

A stroke only ever targets one sprite, however large the brush, so at most
one preview picture exists. It is reused for another
sprite of the same size, recomputed when the sprite's content or mask is
replaced (a stroke commit, undo or redo, a finished generation), and dropped
when the brush leaves the sprite, the canvas or the tool.

## The mask view follows the preview

In the mask modes the preview also keeps a mask picture: the sprite's mask
with the effect applied, the size of the sprite. The sprite's preview is
composited through it, and the mask view tint draws it, so tint and sprite
always show the same click or stroke. During a stroke the tint stays on the
painted sprite wherever the pointer goes. While the eyedropper is armed the
tint is gone together with the preview. Paint and erase keep no mask
picture.
