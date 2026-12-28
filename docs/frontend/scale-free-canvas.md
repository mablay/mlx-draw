# Scale-free canvas

The canvas has no scale of its own. World units only place sprites relative
to one another; they carry no resolution and no minimum size. A picture
built a thousand times larger or smaller in world units renders to the same
pixels.

- The raster of any canvas render is sized at about one megapixel for its
  aspect, or at the native size of the sprite it goes into. It never
  follows the size of the area in world units.
- World rects stay fractional. Rounding happens only in pixels.
- Whether a drag is too small to count is decided in screen pixels.
