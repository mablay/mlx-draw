# Text Boxes

Image models draw lettering poorly, so text is placed as real text instead.
A **text box** is a sprite whose pixels are drawn from an editable text
record. It stays editable — content, font, size, colour, style, alignment —
until the user rasterizes it into plain pixels.

## Model

A text box is an ordinary sprite with one extra field: its **text record**.
Every other sprite has no record. Because it is a sprite, everything that
works on sprites works on a text box unchanged: selection, move, rotate and
scale, z-order, groups, visibility, opacity, effects, export, redraw over
it, Magic Mask, thumbnails and the project file's cover image.

The record holds:

| Field          | Meaning                                                  |
| -------------- | -------------------------------------------------------- |
| content        | the text; a line break starts a new line                 |
| font           | one font from the bundled catalogue                      |
| size           | the font size in the sprite's own raster pixels (4–2048) |
| colour         | one opaque colour                                        |
| bold, italic   | weight and style                                         |
| alignment      | left, centre or right                                    |
| vertical align | top, middle or bottom                                    |

The record is the source of the sprite's content raster: changing it draws
the content again. The mask is separate and never touched by the text, so
the mask brush can hide or reveal parts of a text box without ending its
editability.

The raster size is fixed when the box is drawn, like any sprite's native
resolution: about one megapixel at the drawn aspect ratio, as for an empty
sprite. The transform's resize handles stretch a text box like any other
sprite — the glyphs stretch with the box — and the text is never re-wrapped
by a transform.

## Fonts

The app ships a small catalogue of open-licence fonts with a weight axis:
a sans (Inter), two serifs (Lora, Playfair Display), a condensed sans
(Oswald), a monospace (JetBrains Mono) and a handwriting face (Caveat). All
but Oswald and Caveat have a true italic; the others are slanted by the
browser. Bundling them means a text box renders the same on every machine
and offline.

A canvas draws with a fallback face while a font is still loading, so every
render first waits until the face, and the character subsets its text
needs, have loaded. An unknown font name in a record falls back to Inter.

## Rendering

The raster is the box:

- Each line break starts a new line. Every line then wraps at the raster
  width, greedily by word; a word wider than the box breaks between
  characters.
- Lines advance by 1.2 times the font size. The block of lines is placed by
  the vertical alignment and each line by the horizontal alignment.
- Text that does not fit is cut off at the raster edges. The box never grows
  for it.

A project file stores a text box's rasters like any sprite's, plus its text
record (see [project file format](../project-file-format.md#text-boxes)).
Loading keeps the stored pixels exactly and does not draw them again; the
next edit draws from the record.

## What a text box allows

Operations that write a sprite's content pixels would be overwritten by the
next text edit, so they are unavailable on a text box until it is
rasterized: Paint and Erase brush strokes, the semantic fill and paint
stroke actions with a content target, and Liquify of the sprite itself. The
brush shows no cursor preview over a text box in those modes, and a press
explains that the text needs rasterizing first. Liquify on a selected text
box falls back to dragging a rect, which makes a new plain sprite.

Mask edits stay available: the mask brush, mask inversion, and Delete
within Mask.

Operations that make new sprites from what a text box shows produce plain
sprites: merge, 3D Turn, redraw, generation and Magic Mask cut-outs.
Duplicate copies the text record, so the copy is a text box too. Flatten
bakes the footprint into the sprite's content and so turns a text box into a
plain sprite; undo restores the record.

**Rasterize** drops the text record and keeps the pixels byte-identical. It
is one undoable step; undo makes the sprite a text box again.

## Creating a text box

A drag with the text tool draws a new box on top of the stack. It starts
with the word "Text" at a size that fits the box, in the last font, colour,
style and alignment the user chose in the Text panel. The new box is
selected and the panel edits it at once. Creation is one undoable step.

Pasting text (⌘V with text but no image on the clipboard) also creates a
text box, holding the pasted text in the last Text panel style, sized to
fit it and centered in the view (see [clipboard](./clipboard.md#pasting)).

## Editing

Every change of a record is one undoable step that holds the content raster
before and after it, so undo and redo restore the exact pixels. An edit
that changes nothing adds no history entry.

Typing and size-slider drags preview live on the canvas without history. A
run of changes becomes one history entry when the user pauses typing for a
moment, leaves the text field, ends the slider drag, selects another box or
leaves the tool. Escape in the text field restores the text from before the
run. Every other control applies one edit at once.

## The text tool

The text tool sits in the toolbox; its default key is `k`. With the tool
active:

- a drag on the canvas, or one starting over a sprite that is not a text
  box, draws a new text box;
- a press on a text box selects it, and a drag moves it;
- a click on anything else clears the selection.

The transform handles of the selected box work in every tool. A double
click on a text box — with the select tool or the text tool — switches to
the text tool and puts the cursor at the end of the Text panel's text
field, ready to type.

## The Text panel

The panel shows at the bottom centre while the text tool is active. With no
single text box selected it says how to place or pick one. Otherwise it
offers:

- a multi-line text field — Enter adds a line;
- the font, a size slider, and a colour;
- bold and italic toggles;
- horizontal and vertical alignment;
- **Rasterize**.

The size is shown in canvas units — the raster size times the box's
vertical scale — so the number matches what the user sees after a stretch.
In the Sprites Panel a text box's row carries the text icon, and an unnamed
text box is labelled with its first line of text.
