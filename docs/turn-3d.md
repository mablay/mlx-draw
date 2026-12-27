# 3D Turn

Parts of a picture often sit at a slightly wrong angle against their
surroundings, and sprites are flat: move, scale and rotate act only in the
picture plane. **3D Turn** estimates the depth of one sprite from its own
pixels, builds a mesh of it for the length of a session, lets the user turn
that mesh in place over the live document, and writes the rendered view back
as a new sprite. The user then repairs the artifacts with a normal redraw.

The estimate comes from the backend's single-image geometry model (see
[backend geometry](./backend/geometry.md)); everything else — meshing,
drawing, gestures, the commit — happens in the browser.

## The camera is the sprite's own

The document's background is a fixed picture, so the object turns and the
camera does not. The camera is the one the model predicted for the sprite's
raster: its pinhole intrinsics and an identity pose. The sprite's local raster
is that camera's image plane, so rendering the untouched mesh through it
reproduces the source pixels and a session opens as a visual no-op. Every
gesture moves the object relative to this camera.

Because the picture plane is the sprite's own raster space, the rendered view
is placed with the sprite's ordinary world transform. Rotated and scaled
sprites need no extra math.

## The session

Pressing `r`, or choosing 3D Turn in the toolbox, enters the tool. Exactly
one visible, settled sprite must be selected. Without one the tool still
enters, and its panel asks for a sprite: a click on a visible, settled sprite
selects it and starts the session, and Esc leaves, as in the other
sprite-based tools. The session has four states:

- **Awaiting.** No usable sprite was selected on entry. Nothing is touched.
- **Inferring.** The sprite's raster goes to the backend. A non-empty sprite
  sends only its own content, with the alpha of what is visible, so pixels
  hidden under its mask still give the model context. An empty sprite first
  takes the flattened canvas inside its rect, in memory — the same extract
  Flatten produces — which is then both the depth input and the texture. The
  panel shows progress; Esc cancels. The first run loads the model.
- **Turning.** The mesh exists and the user moves the object. The view
  re-renders on every pose change and when the viewport zooms.
- **Applying.** The posed mesh is rendered to a new sprite.

The session is never on the command stack, and undo and redo are unavailable
while it is live. A tool switch or Esc tears it down exactly once, leaving the
document untouched and the source selected again.

## The view in the document

While turning, the source sprite is untouched in the document. Its node swaps
its picture for a transient image fed by an offscreen WebGL canvas, at the
source's z-position, so sprites above it still cover it. The canvas covers the
mesh's projected footprint, which may extend past the original rect, and is
rendered at screen resolution.

## The mesh

- Vertices come from the answer's coarse grid, extended by one ring so the
  mesh reaches the raster's border. Texture keeps the sprite's full native
  resolution, so sharpness is not lost to the coarse geometry.
- Each cell carries the classification the backend gave it: kept, cut by a
  depth jump, transparent, or invalid. Transparent and invalid cells are never
  drawn, so the backdrop never becomes a wall.
- **Stretch or holes.** Stretch keeps the cut cells, so a surface bridges a
  depth jump like a rubber sheet; holes leaves them open. The two index sets
  switch instantly, and the choice persists as a UI preference. A second toggle
  tints the stretched cells so the user sees how much will need repair.
- The texture is the sprite's content through its mask, premultiplied. Texels
  with alpha of one half or more are drawn opaque and write depth, so the
  nearest surface wins; softer edge texels are then blended over without
  writing depth.

## Pose

The pose is plain data:

- a rotation about the **pivot**, as three angles composed like a camera
  orbit: yaw about the object's own vertical axis, then pitch about the
  horizontal axis of the view, then roll in the picture plane;
- an in-plane move and a depth offset, as fractions of the pivot's depth;
- the **perspective**: a focal-length multiplier;
- the pivot, a point on the surface.

The default pivot is the median point of the visible surface. Clicking sets
the pivot to the surface point under the cursor, and a marker shows it. The
object keeps its place when the pivot moves; only later turns act about the
new point.

A crop has a narrow field of view and an off-centre principal point, so the
model's estimate of the camera is unreliable there. The perspective slider
changes the focal length and dollies the object along the view axis so the
pivot keeps its apparent size: only the strength of the perspective changes.
At 1 the view is exactly the source.

## Gestures and keys

| Input       | Effect                                                    |
| ----------- | --------------------------------------------------------- |
| drag        | orbit about the pivot: sideways turns, up and down tilts  |
| shift-drag  | roll within the picture plane                             |
| alt-drag    | move in the picture plane                                 |
| click       | set the pivot to the surface point under the cursor       |
| backspace   | reset to the identity pose (the pixel-exact source)       |
| enter       | apply                                                     |
| escape      | cancel                                                    |

A drag moves the object the way it would appear to a camera orbiting the
pivot. Horizontal travel sets the yaw and vertical travel the pitch, both
measured from the press point, so the pose depends only on where the cursor
is and not on the path it took: bringing the cursor back to the press point
restores the pose the drag started from. A drag never changes the roll. The
pitch stops at 90 degrees either way, straight above and straight below.

Drags are read in screen directions, however the sprite is rotated or flipped
on the canvas: the surface follows the cursor.

Only shift-drag rolls the object. On a rolled object the orbit's axes are
rolled too, so the surface still follows the cursor. Every rotation is about
the pivot, so its surface point stays in place.

Trackpad pan and pinch stay the global canvas defaults. The panel adds the
perspective and depth sliders, the stretch/holes switch, the tint toggle and
Reset, Apply and Cancel buttons.

## Commit

Applying dispatches the `turn-sprite-3d` action with the pose as plain data
(angles in degrees, the pivot as a pixel of the sprite's own raster), so the
panel, the hotkey and the agent bridge produce the same state. Dispatched with
no session, the action infers the geometry first and resolves after the commit.

The handler renders the posed mesh offscreen at the source's own detail — one
output pixel per source raster pixel — over the projected footprint, scaled
down only when the footprint would exceed the
[sprite size](backend/size-contract.md#sprite-size) of about one megapixel.
Nothing is clipped. The new sprite's content is the un-premultiplied colour,
its mask the rendered alpha, and its transform the source's transform moved to
the footprint's origin; name, opacity and visibility carry over, provenance is
empty.

One `turnSprite3d` command inserts the new sprite directly above the source
(inside the source's group when it has one) and removes the source, as Merge
does, and selects the result. One undo removes the new sprite and restores the
source byte-exactly with its order, group and selection.

## Failures

A backend that is unreachable, or a model that fails to load or run, ends the
session with a toast and returns to the select tool; nothing in the document
changes. A sprite with nothing visible to turn is refused the same way.
