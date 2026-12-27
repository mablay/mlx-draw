# Replace area

Replace and Patch work on an **area** the user selects on a sprite: Replace
draws something new there from a prompt, Patch continues the surrounding
picture over it without one. This document covers selecting the area, the
two actions and their results. The render itself is described in
[redraw modes](./redraw-modes.md) and [inpainting](../backend/inpainting.md).

## The area

Each sprite can hold one area, in its own pixels, so it follows the sprite
when it moves, scales or turns. It is separate from the sprite's alpha mask:
the mask decides what is visible, the area decides what is drawn anew, and
editing one never changes the other.

- **Pictures and cut-outs** start with nothing selected.
- **Empty sprites** start with their whole rect selected, since they exist to
  be filled. The first stroke or object added replaces that start.
- **Results** of Patch and Replace start with nothing selected.

The area is session state. It is not saved in the project and is gone after a
reload, when another document is opened, or when the sprite is
[cropped](./crop.md#the-result). Submitting keeps it on the source,
so undo or selecting the source again brings it back.

## Selecting an area

The area is edited while the Generate tool is in Replace mode with exactly one
idle sprite selected. The panel then offers Brush or Object, Add or Erase for
the brush, and three whole-area edits: Clear, Invert, and Use sprite shape,
which selects what the alpha mask shows. The sprite keeps its thin selection
border but no transform handles, because a press draws. With nothing or several
sprites selected, the pointer selects and drags as elsewhere in the Generate
tool.

A click beside the sprite selects the sprite under it, or clears the selection
over empty canvas.

### The brush

A blue ring shows the brush, dashed while it erases. Alt-drag changes its
size, which it shares with the brush tool. Its edge is always hard and its
strength full: every touched pixel is redrawn completely, so a soft edge would
select more than it shows. Next to the sprite, over empty canvas, a press
paints as long as the ring reaches the sprite, so edges are easy to cover.

### Picking objects

With Object chosen, hovering previews the object under the pointer. A click
adds it, an alt-click takes it out (previewed in red), and Tab goes through
the sizes the segmenter offers, from part to whole. The segmenter sees the
flattened picture inside the sprite's rect, so objects of sprites below an
empty sprite can be picked too.

A picked object is grown by 2 % of its longer side, at least 3 sprite pixels.
A segmentation hugs its object, and a rim left outside the area would make
the old object grow back.

## Patch and Replace

Replace mode has two submit buttons. Each is disabled only for its own reason,
shown as its tooltip.

|          | Patch                                       | Replace                              |
| -------- | ------------------------------------------- | ------------------------------------ |
| Does     | continues the surrounding picture           | draws what the prompt describes      |
| Uses     | the inpainting model, under a second        | the chosen model, prompt, seed, effort |
| Needs    | the inpainting weights, picture around the area | the Replace feature and a model  |

Only one of them runs at a time, and neither beside another generation. Esc
cancels either.

### Patch

Patch shares its fill and its patch sprite with Magic Mask's Remove
([object removal](../object-removal.md)), with a fixed reach: 1 % of the
area's longer side at full strength, then a 3 % fade. The picture around the
area is read wherever the scene has any, also past the sprite's own rect, so
an area filling an empty sprite works. Without any picture around the area
Patch refuses. It leaves the prompt, the seed and the mode as they are, so the
same area can be replaced right after.

### The result

The result is a new, selected sprite above the source, visible only where the
picture was redrawn. It shows without tint or crop outline, so it can be
inspected at once.

## Running again

Painting on a result starts a new area on it. With nothing painted, both
buttons run the **same source and area** again, for example with another
prompt, or Replace after Patch. The earlier visible results of that area are
hidden first: they are not part of the new context, and the new result goes
above the selected one. One undo removes the new result and shows the earlier
ones; so does a run that is cancelled, stopped by SFW mode, or fails.

The panel's hint line says that the same area is used, and for Replace that a
fixed seed with an unchanged prompt and model gives the same picture. Patch
is disabled on an unpainted Patch result, since the fill would be identical.
Running again needs the source sprite and is not available after a reload.

## What the canvas shows

The blue tint is the area as drawn, live during a stroke. While the pointer is
over the panel, the tint shows what a run would cover instead: over the Patch
button the patch with its fade, elsewhere Replace's change mask with the crop
as a dashed outline. On an unpainted result this is the area that would run
again. When a run ends under a resting pointer, the result stays clean until
the pointer enters the panel again.

## Keys

The keys live in their own [hotkey scope](./hotkeys.md#scopes-and-precedence)
while an area is edited, and can be rebound.

| Key       | Action                                                      |
| --------- | ----------------------------------------------------------- |
| `b`, `v`  | Brush                                                       |
| `o`       | Object                                                      |
| `x`       | switch between Add and Erase (from Object: Brush, erasing)  |
| `,` `.`   | brush size                                                  |
| Tab       | next object size                                            |
| ⌘Z, ⌘⇧Z   | undo and redo area edits, then the document's               |
| `p`       | Patch                                                       |

Replace runs with the general redraw key.

## Automation

`replace-area-edit` clears, inverts, strokes, picks an object at a point, and
undoes or redoes, all in the sprite's own pixels. `replace-area-patch` runs
Patch. The redraw action with the `replace` variant uses the same area,
running again included. The snapshot reports the selected sprite's area as its
box and coverage, whether it would run again, and whether a patch is running.
