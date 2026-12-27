# Sprite Effects

Sprite effects change how a sprite looks without changing its pixels.
Like opacity, they are values on the sprite that every renderer applies
while drawing the sprite's composite. The rasters — content, mask, and
composite — are never written, so an effect can be changed or reset at any
time, survives save and reload, and costs nothing to undo.

## Model

Each sprite carries five effect values next to its opacity:

| Effect     | Range       | Neutral | Meaning                                              |
| ---------- | ----------- | ------- | ---------------------------------------------------- |
| exposure   | −3 … +3     | 0       | Brightness in stops: each stop doubles or halves it. |
| contrast   | 0 … 2       | 1       | 0 is flat mid grey, 2 is twice the contrast.         |
| saturation | 0 … 2       | 1       | 0 is greyscale, 2 is twice the colour.               |
| hue        | −180 … +180 | 0       | Shift around the colour wheel, in degrees.           |
| blur       | 0 … 64      | 0       | Gaussian blur radius in the sprite's own pixels.     |

A hue shift moves every colour by the same angle; greys, black and white
stay as they are. It keeps the perceived brightness roughly constant rather
than the vividness: pure red shifted by 120 degrees becomes a dark green.

A value is clamped into its range wherever it is written: the store, the
commands, the slider previews, and the project-file decoder. New sprites,
imports, generation results, merged sprites, and Magic Mask cut-outs start
neutral. A duplicate and a 3D Turn result keep their source's effects;
pixels that already show the effects (a flatten, a merge, a cut-out) start
neutral so the effects never apply twice.

The project file stores only the non-neutral values of each sprite; see
[project-file-format](../project-file-format.md#sprite-effects).

## Rendering

One filter definition serves every place a sprite is drawn: the live
stage, the export and fitted flatten, every redraw extract, flatten in
place, merge, the Magic Mask scope and cut-outs, the single-sprite
download, and the Sprites Panel thumbnail. So every bake shows exactly
what the stage shows.

- The effects become one canvas filter in a fixed order: exposure, then
  contrast, then saturation, then hue, then blur. Neutral effects set no filter, so
  an unchanged sprite draws byte-identically to a plain draw.
- Canvas filter lengths are output pixels, not the drawing's own units.
  The blur radius is therefore multiplied by the scale of the current
  drawing matrix — sprite transform, destination scale, zoom, and pixel
  ratio — so a blur looks the same at any zoom and in any bake resolution.
  The thumbnail shrinks the sprite by drawing it at a fitted size rather
  than through the matrix, so it scales the radius by that fit factor too:
  a thumbnail blur looks like a miniature of the stage blur.
- On the stage the filter is applied inside the sprite's image drawing;
  the sprite's hit region stays its plain image rectangle. Opacity still
  applies after the effects.
- Bounds, masks, jobs, brush targets, and hit-testing ignore effects, as
  they ignore opacity. A blur halo that reaches past the sprite's raster
  rectangle is drawn on the stage and in scene bakes, but the bounds do
  not grow for it: the fitted export and the single-sprite download clip
  the halo at the raster rectangle.
- Effects use the canvas filter, which Chromium and Firefox support.

## Flatten

Flattening a sprite bakes everything visible in its footprint — its own
opacity and effects included — into its content, then resets opacity to 1
and the effects to neutral in the same undoable command. The footprint
looks the same before and after; undo restores the effects.

## Sprites Panel

Each sprite row has six appearance buttons in a row: opacity, exposure,
contrast, saturation, hue, and blur.

- A button's icon is highlighted while its value is not neutral, so the
  row shows at a glance which effects are active.
- Clicking a button extends the sprite's card downward with a panel
  across the card's full width: the effect's name, its current value, a
  reset button, and a slider. The pressed button turns into a tab joined
  to that panel, so it is clear which effect the slider belongs to.
- Only one slider is open at a time. Clicking another button of the same
  card switches the panel to that effect; clicking the open button again,
  clicking anywhere else, or pressing Escape closes it. While it is open,
  the card cannot be dragged to reorder, so a slider drag never starts a
  reorder.
- Double-clicking a button resets that effect to neutral.
- When the row is selected, an edit applies to every selected sprite;
  otherwise it applies to that row's sprite only. The slider shows the
  row's own value.
- One slider gesture is one undoable command over all its target
  sprites, each with its own before value. The live preview during the
  drag writes no history; Escape during a drag restores every target. A
  reset is one command too.
