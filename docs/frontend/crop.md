# Crop

The **Crop tool** cuts a sprite down to a smaller rectangle. What is kept
looks exactly as before: same place, size and proportions on the canvas.
Everything outside is removed for good; only undo brings it back. No model
is involved.

Expand's frame can be dragged into a sprite too, but there it only limits
what the model sees, and the sprite itself is never cut
([Expand](./expand.md#the-frame)).

## Entering

The toolbox button or its key (default Shift+C) starts the tool on the
selected sprite. It needs exactly one visible, settled sprite. Otherwise the
panel asks for one, and a click on a sprite picks it. A text box has to be
rasterized first, because its next text edit would draw the content again.

## The frame

The frame starts at the sprite's whole rect. It uses the same outline and
eight handles as [Expand's frame](./expand.md#handles), turned with the
sprite, in place of the transform handles. The part that will be cut away is
dimmed, and a label beside a dragged handle shows the size that is kept.

A side moves inward only, in whole pixels of the sprite's raster, and
settles on the sprite's own edge when close to it. At least 64 sprite pixels
(or all of a smaller side) stay on each axis. Presses beside the handles do
nothing, so a stray click cannot change the selection.

The frame is session state: not part of the document and not undoable. It is
void when another sprite is selected, when the sprite's pixels are replaced,
and when the tool is left. The document's undo and redo are unavailable while
the tool is active.

## The panel

The panel takes the generation panel's slot. It shows the size that is kept
and, for a small crop, the raster it is stored in
(`600 × 500, stored at 1152 × 960`).

| Input     | Effect                                  |
| --------- | --------------------------------------- |
| Enter     | apply, then switch to the select tool   |
| Backspace | back to the whole sprite                |
| Escape    | leave without cropping                  |

Switching to another tool leaves without cropping too.

## The result

Applying is one undoable command. The sprite keeps its id, name, z-order,
group, opacity, effects, provenance and selection. Content and mask are cut
alike.

- A result of **0.8 megapixels or more** keeps its pixels bit for bit.
- A **smaller result** is stored in a new raster of about one megapixel,
  shaped to the area it covers on the canvas like any new sprite's
  ([sprite size](../backend/size-contract.md#sprite-size)). Later strokes and
  mask edits then have a fine pixel grid to work on. The picture is resampled
  onto that grid, which adds no detail; the transform makes up for the
  difference in size and proportions, so nothing moves or stretches.
- When that raster would have fewer pixels on either axis, which happens for
  strongly stretched or very thin sprites, the kept pixels stay as they are.

The blur effect is held in the sprite's own pixels, so it is adjusted to the
new raster and looks the same, up to its maximum.

A [Replace area](./replace-area.md) of the sprite is dropped, since it is
held in the old pixels. Undoing the crop does not bring it back.

## Automation

The crop action names a sprite and the whole pixels to cut per side. The
panel, the key and the [agent bridge](./agent-bridge.md) all dispatch it. It
is refused for a hidden or unsettled sprite, a text box, and a cut that
leaves too little.
