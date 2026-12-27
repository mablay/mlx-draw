# Clipboard

Copy (⌘C), cut (⌘X) and paste (⌘V) move sprites through the system
clipboard. A copied sprite also pastes into other applications as an
ordinary image, and images and text copied in other applications paste
into the canvas. None of it asks for a browser permission.

## What the browser allows

The macOS clipboard holds one item at a time: whatever was copied last, in
any application. An item can carry several representations of the same
content (an image as PNG and TIFF, text, HTML, a link), and the pasting
application picks the richest one it understands.

A web page gets a narrow, prompt-free part of this:

- **Writing** images (PNG) and text works while the page has focus and the
  user has just pressed a key or clicked. The browser re-encodes the image
  on the way in, so only its pixels arrive: metadata in the file does not.
- **Reading** happens only through the browser's own paste event, which
  hands the page the clipboard's image file and its text.
- **App-specific formats** written next to the PNG are invisible to the
  paste event, and writing one makes the browser ask for clipboard access.
  The app does not use them.

So the clipboard itself can only carry a flat picture. The sprites behind
it travel through the clipboard cache instead.

## What a copy writes

⌘C copies the selected sprites. Pending sprites are skipped with a notice.
A copy writes two things at once:

- **To the system clipboard:** one PNG of the copied sprites as the canvas
  shows them, with opacity, effects, rotation and stacking order applied.
  It covers the smallest rectangle containing the sprites, at the pixel
  density of the sharpest of them, so a single unscaled sprite copies at
  its own resolution. The longest side is at most 4096 pixels. Hidden
  sprites draw nothing; a copy of only hidden sprites writes a single
  transparent pixel. This is the image other applications paste.
- **To the clipboard cache:** the sprites themselves, next to the
  fingerprint of that PNG.

⌘X does the same and then deletes the copied sprites as one undoable
step. Undo brings the sprites back; the clipboard keeps the copy.

## The clipboard cache

The cache holds the last copy only. It stores the copied sprites in the
project file format (see [project file format](../project-file-format.md)):
content and mask rasters, effects, text record, name, opacity, visibility,
transform and stacking order. Groups are not kept. The stored sprites are a
snapshot: editing the originals after copying does not change what pastes.
A paste is exactly as faithful as saving and reopening a project: masks
and transparency come back byte for byte, colours within the format's
small tolerance.

The cache lives in the browser's IndexedDB, in a database of its own
(`mlxdraw-clipboard`, store `clip`, key `current`). It survives reloads and
is shared by every tab of the app, so a copy pastes into another tab too.

The **fingerprint** is the PNG's exact width and height plus a hash of its
raw pixel values. The clipboard round-trip keeps every pixel exact, while
the file's bytes change, so the pixels are what identifies a copy.

## Pasting

⌘V, or Paste in the browser's Edit menu, arrives as the browser's paste
event. It is not an entry in the shortcut table and cannot be rebound. It
does nothing while the destructive confirm dialog or the shortcuts dialog
is open, and a focused text field keeps its own text paste. While a Magic
Mask, 3D Turn, Liquify or Crop session runs, a paste is refused with a notice.

The paste looks at what the clipboard item carries, in this order:

1. **An image that matches the cached fingerprint.** The item is still the
   app's own last copy, so the cached sprites are restored: fresh ids, the
   copied transforms (in place, where they were copied), on top of the
   stack, ungrouped, in their copied order. They become the selection. One
   undoable step; undo restores the selection from before.
2. **Any other image.** Something newer was copied, here or in another
   application. The image is imported exactly like a dropped image file:
   scaled down to the [sprite size](../backend/size-contract.md#sprite-size)
   when it is larger, centered in the view, fitted to half of it.
3. **Text without an image.** The text becomes a new text box in the last
   Text panel style at a font size of 64 screen pixels, its box as
   wide as its longest line (wrapping past 1024 raster pixels) and as tall
   as its lines, up to 1024 raster pixels. A longer text gets a smaller
   raster font, down to 12 pixels, so that it fits; only what is still too
   long is cut off. It appears centered in the view, shrunk to at most half
   the view's width.
4. **Nothing usable.** Nothing happens.

Because the clipboard always holds the newest copy, a mismatch always means
something else was copied since, and the newest copy wins. An image that
travels through another application unchanged, and is copied back, still
matches and restores the sprites: its pixels are the same.

If the cache cannot be read or decoded, the pasted image is imported
instead, so a paste never fails silently.

An imported image, pasted or dropped, keeps its transparency in the
sprite's **alpha mask**: the content gets the image's colours fully
opaque, including colours hidden under transparent pixels, and the mask
gets the image's alpha. A cut-out from another application therefore
arrives with an editable outline, and Blend and Replace read it like a
Magic Mask cut-out's ([redraw modes](./redraw-modes.md)). Reading the
hidden colours needs the image decoded without premultiplied alpha, through
WebGL; where that is not possible (no WebGL 2, vector images, images larger
than the GPU's texture limit), the ordinary browser decode is used, and the
colours under fully transparent pixels are lost.

## Limits

- **Copying into other applications carries only the picture.** Masks,
  effects as settings, text records and separate sprites exist only in the
  cache.
- **A copy needs a focused page.** The browser refuses clipboard writes
  from a page without focus; the failure is reported as a notice, and the
  cache is still written.
- **Clearing site data clears the cache.** A paste then imports the image.

A full-fidelity alternative exists but needs the user's opt-in: the
browser's clipboard read access, granted once through a browser prompt,
would let the app read its own format directly from the clipboard. The app
does not ask for it.
