# Liquify

Liquify pushes pixels around without repainting them: nudge a jawline, bloat
an eye, twirl a curl, and then usually redraw the result. The picture sits on
a grid of vertices laid over its raster. Brushes move the **vertices**, never
the pixels, and the picture is drawn stretched across the moved grid, so it
bends smoothly and never tears.

Everything happens in the browser; no backend is involved.

## Scope

Pressing `l`, or choosing Liquify in the toolbox, enters the tool. What it
works on depends on the selection at that moment:

- **One visible, settled sprite selected — sprite scope.** The grid lies over
  that sprite's own raster, at its native resolution. Applying warps the
  sprite **in place**: content and alpha mask are warped by the same grid,
  and the sprite keeps its identity, rect, name, group, opacity and
  provenance.
- **Nothing selected — rect scope.** The next drag pulls out a rectangle.
  Releasing it flattens everything visible inside the rect into one raster
  of about one megapixel, held by a transient frame sprite at the top of the
  stack, and the grid lies over that raster. Applying adds the warped picture
  as **one new sprite on top**; the sprites underneath stay untouched.
- **Several sprites, or a hidden or pending one, selected.** A toast says so,
  and the tool falls through to framing.

The frame sprite of a rect scope is transient in the same way as Magic Mask's
frame: autosave, save, export and every flatten and bounds pass skip it, it is
never on the command stack, and every ending of the session removes it once.

## The session

The session has four states:

| State    | Meaning                                       |
| -------- | --------------------------------------------- |
| idle     | no session                                    |
| framing  | waiting for the rect drag (nothing selected)  |
| editing  | the grid exists; strokes warp the live view   |
| applying | the warped rasters are being committed        |

While editing, the source pixels stay untouched in the document. The target
sprite's node swaps its picture for a transient view, rendered by WebGL at
screen resolution and at the target's z-position, so sprites above it still
cover it. The canvas dims outside the target's rect, and a ring shows the
brush's true footprint, mapped through the target's scale and rotation.

The selection is empty during the session, so selection-scoped shortcuts are
unavailable. Escape ends a sprite-scope session at the select tool, with the
source selected again. A rect-scope session returns to framing (its frame
removed) for the next drag, and Escape while framing leaves the tool.

While strokes are unapplied, only Apply or Cancel leaves the session.

## Brushes

Every brush weighs its effect with a smooth falloff: full at the centre,
nothing at the rim. **Size** is a share of the target raster's shorter side,
the same convention as the paint brush. **Force** is the share of the full
effect one stamp applies at the centre. Both persist as preferences, as does
the last mode.

| Mode    | Key | Effect                                                       | Alt reverses to       |
| ------- | --- | ------------------------------------------------------------ | --------------------- |
| Warp    | `w` | moves the picture along the pointer's motion                 | —                     |
| Bloat   | `b` | pushes away from the brush centre                            | pucker                |
| Pucker  | `p` | pulls toward the brush centre                                | bloat                 |
| Twirl   | `c` | rotates clockwise about the brush centre                     | counter-clockwise     |
| Smooth  | `e` | relaxes jagged distortion toward its neighbours' average     | —                     |
| Restore | `r` | pulls the picture back toward the original                   | —                     |

Warp stamps along the drag, evenly spaced, each carrying the motion since the
previous one. The other modes stamp at even spacing along the path and keep
stamping at a fixed rate while the pointer is held still, so holding a bloat
over an eye keeps growing it.

Brushes act on what the user sees: a stamp finds the vertices whose current
position lies inside the brush, whatever earlier strokes moved. The grid's
border vertices are pinned, so the warped picture always fills exactly the
target's rect — no gaps open, and the sprite never needs to grow. Content
pushed past the border is clipped.

The grid has about 128 cells along the raster's longer side, with square
cells. The picture keeps the raster's full resolution between vertices.

## Strokes and undo

One pointer gesture is one **stroke**: its mode (with alt already resolved),
radius, force and ordered stamps, all in the target raster's pixels. The
stroke list is the source of truth. Undo, redo and reset rebuild the grid by
replaying the strokes up to the undo boundary from the pristine grid.

Inside a session, Cmd+Z undoes the last stroke and Shift+Cmd+Z redoes it; a
new stroke drops the redo tail. Backspace resets to the original picture
while keeping the strokes as the redo tail, so a reset can be redone. The
document's own undo and redo are unavailable while a session is live.

## Apply

Enter, or Apply in the panel, dispatches the `liquify` action with the
session's strokes as plain data, so the panel, the hotkey and the agent bridge
produce the same state. Its scope is either a sprite id or a world rect.
Sprite-scope strokes are in the sprite's raster pixels; rect-scope strokes are
in world units from the rect's origin. Dispatched with no session, the action
builds the grid itself (and, for a rect, the flattened frame) and commits
directly.

The handler replays the strokes and renders the warped raster at the
target's native size, one output pixel per raster pixel, writing the sampled
texels straight through so content and mask stay aligned. Strokes that leave
the grid unchanged are rejected.

- **Sprite scope.** One `liquifySprite` command swaps the sprite's content and
  mask for their warped versions through the document's write funnel. One
  undo restores both rasters byte-exactly. The sprite stays selected.
- **Rect scope.** One `liquifyRect` command consumes the frame and adds the
  warped picture, with an opaque mask, as a new sprite on top at the rect,
  and selects it. One undo removes it.

The session ends and the tool switches to select.

## Panel and keys

The panel takes the generation panel's slot while a session is live. It shows
the modes with their keys, the Size and Force sliders, the stroke count with
stroke Undo and Redo, and Reset, Apply and Cancel.

| Input           | Effect                                                  |
| --------------- | ------------------------------------------------------- |
| drag            | pull out the rect (framing), or paint a stroke          |
| alt-drag        | paint a stroke with the mode reversed                   |
| `w b p c e r`   | choose warp, bloat, pucker, twirl, smooth, restore      |
| `,` / `.`       | brush smaller / larger                                  |
| Cmd+Z           | undo the last stroke                                    |
| Shift+Cmd+Z     | redo a stroke                                           |
| backspace       | reset to the original picture                           |
| enter           | apply                                                   |
| escape          | cancel                                                  |
| `l`             | enter the Liquify tool                                  |

The session keys take precedence over the global bindings only while a
session is live. Trackpad pan and pinch stay the global canvas defaults.
