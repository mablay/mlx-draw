# Resolution map

Holding a key (default `z`), or the stacked squares left of the Sprites
Panel's title, colours the picture by resolution, to find the
areas that were zoomed into and refined. It is a hint, not a mode: letting
go removes it, and panning and zooming work while it shows.

## What it measures

A sprite's density is its raster pixels per world unit. World units carry
[no resolution of their own](./scale-free-canvas.md), so only ratios count:
the coarsest visible sprite is 1×, and a sprite with eight times its
density is 8×.

Colours run from dark blue (coarse) to yellow (fine). Every doubling is the
same step. The range covers the whole document, not the visible part, so a
sprite keeps its colour while the view moves. It spans at least 1× to 2×,
so nearly equal sprites look alike. The legend names both ends.

The map shows pixel density, not detail: a blurry picture stretched over
many pixels counts as fine.

## What it shows

- The picture turns grey under the map, so its own colours do not mix with
  the map's.
- Each sprite is coloured in its own visible shape, in stacking order, so
  the colour belongs to the sprite seen on top.
- Hidden and empty sprites are left out and do not affect the range.
- A sprite too small to see at the current zoom is drawn as a dot of fixed
  size.

The map is taken when the key or button goes down. Changes to the document show the
next time it is pressed.
