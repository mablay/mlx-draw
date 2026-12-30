# Replace

Replace is the redraw variant that draws an area anew, with the scene
around it as context: a new subject, a removed object's background, a new
material, or the edge band that blends a pasted cut-out into its scene. The
other variant, Refine, keeps the content and improves it
([masked redraw conditioning](generation.md#masked-redraw-conditioning)).

## Request

A Replace job is a redraw job (`POST /jobs`, see
[job lifecycle](job-lifecycle.md)) with `variant: "replace"`.

- The change mask upload is required: it says what is drawn anew and how
  the new pixels are pasted over the old ones.
- An optional second upload, [the strip](#the-strip), names kept picture
  beside the area that joins the redraw late. It has the extract's size;
  any other variant rejects it with a typed 422.
- The recipe is fixed. `feather`, `start_sigma` and `auto_color` are
  rejected with a typed 422; the schedule, seed, prompt and LoRA are sent
  as for any job.
- A mask that selects nothing ends the job with `invalid_params`.
- A missing `variant` means Refine, so a client that does not know Replace
  keeps working.

## Reading the change mask

The client builds the change mask completely; the backend reads it as is:

- **Every pixel above 0 is drawn anew**, as one solid area: it is the black
  hole the ControlNet sees and the area the sampler redraws.
- **The mask value is the paste weight**: 1 replaces the old pixel, values
  in between fade the new pixel into the old one, 0 keeps the old pixel
  exactly.

The mask means the same in both variants: how much each pixel changes in the
final picture. Only the way there differs.

### Shapes that work

The backend cannot tell where a selection ends and its fade begins, so these
rules are the client's. Sizes are percent of the selection box's longer
side, at render size:

- **The area drawn anew is solid; softness belongs outside it.** A soft
  sampling mask leaves new content half transparent (a limb crossing the
  soft edge looks faded), and a fade centred on the selection edge mixes old
  pixels into the new content.
- **New subject or new background:** the selection plus a 1 % margin, at
  least 3 px, fading to 0 outward.
- **Blending a pasted cut-out:** the band around its outline (the soft alpha
  fringe, a 0.5 % strip of the opaque edge, a 3 % ring outside) plus a 1 %
  margin fading to 0 on both sides. Without the margin, both band edges
  show a seam: the brightness step across them is about twice the image's
  own.
- **Bands at least about 16 px wide.** The sampler works at one eighth of
  the resolution and samples the mask once per 8 x 8 block, so a thin band
  loses part of its area to blocks that are not redrawn: 31 % of a 4 px
  band, 16 % of 8 px, 8 % of 16 px.

## The strip

The model always draws a whole picture, with its own slightly different
copy of the kept part, and the new content fits that copy. Pasted against
the original pixels at a hard edge, the difference shows as a line, and
content that crosses the edge is cut off. So the redraw also takes in a
strip of the kept picture beside the area, late in the run, and fades into
the original at the strip's far end instead of at the area's edge.
[Diffusion mechanics](../diffusion-mechanics.md) explains this with pictures.

The strip is an image whose value says how close a pixel is to the area:
1 inside the area where the strip starts, falling evenly to 0 at the
strip's far end, for kept and redrawn pixels alike, 0 everywhere else. The backend reads two things from it:

- **When a block starts.** The strip is divided into five equal bands. In a
  run of 8 steps they start at steps 2, 3, 4, 5 and 6 (counted from 0),
  outward from the area. Until then a block is held at the source, so the
  model sees more of what was there and changes less of it. A block takes
  the band of its pixel nearest to the area.
- **How strongly it is pasted.** Fully over the nearer half, fading to 0
  over the farther half, and never less than the change mask says. The
  high value inside the area matters here: it replaces the change mask's own fade at
  that edge, which would otherwise show the old picture as a thin line
  between the area and the strip.

With another number of steps each band starts at the step whose noise level
is closest to that of its step in the 8-step run, but never at step 0,
which would draw the strip from nothing: with 4 steps at 1, 1, 2, 2 and 3,
with 20 steps at 5, 8, 11, 14 and 16. A single-step run has no later step,
so its strip is not redrawn.

The hole the ControlNet sees is the change mask alone. Without a strip the
hole is redrawn and pasted by the change mask only; Blend works this way,
because it keeps the cut-out's inside exactly.

The client sends closeness rather than steps, so it needs to know nothing
about the schedule. It also chooses where the strip runs:

- **Replace:** 64 render pixels all around the area.
- **Expand:** along the picture's straight edges only
  ([context, hole and fill](../frontend/expand.md#context-hole-and-fill)).

A strip of 64 pixels changes the kept picture by about 2 to 4 of 255 levels
on average. Twice the width hides an edge no better and starts to redraw
details such as an eye.

## The recipe

- **Repaint control:** the union ControlNet's repaint slot (slot 7, see
  [ControlNet union slots](controlnet-union-slots.md)) sees the extract
  with the hole set to black, at strength 0.5 for the whole run.
- **Full noise:** sampling starts from pure noise (Retain 0). The server's
  default start point for redraws does not apply.
- **Solid latent mask:** the hole, scaled to latent resolution, pins
  everything outside it to the extract at every step. With a strip, every
  block the hole touches is redrawn from the first step and the strip's
  blocks join at theirs.
- **No auto-colour.**
- **Paste-back:** the decode is blended over the extract by the paste
  weight. Pixels where the mask and the strip are 0 come back exactly as
  sent.

### Why these values

- At Retain 0 without the control, subjects come out broken (two figures,
  a missing head). With the control, every tested seed gave one complete
  subject from strength 0.5 up; 0.5, 0.8 and 1.0 look alike, and 0.5 held
  across four checkpoints.
- From Retain 30 the half-noised old content plus the control rebuild what
  was there, and a new subject shrinks or disappears. Replace therefore
  never starts from a later point.
- Auto-colour pulls the redrawn area back to the old area's light and
  colour, which removes a large part of every new contact shadow.

## The extract

The backend renders the extract it receives, at its submitted size, like
every redraw ([size contract](size-contract.md)). What the extract shows
matters:

- **Crop around the mask:** the mask's box plus half its size on each side,
  aspect kept between 1:2 and 2:1, scaled to about one megapixel. SDXL draws
  a subject at the size it was trained on; a small mask in a whole frame is
  mostly ignored (a cat on a window sill: 6 of 6 seeds in the crop, 0 of 6
  in the whole frame). Less context (a quarter of the box per side) showed
  the mask outline and doubled a figure.
- **The prompt describes only the crop, positively:** what is visible in
  it after the change. A noun in the prompt tends to become an object in
  the hole, so a removal prompt names the background, not the removed
  thing.

## Known limits

- The strip treats the edge, not the content: an area drawn sharper than
  its surroundings, or in another light, still stands out.
- A picture that already darkens towards its own edge keeps that shade
  when it is expanded. Cropping the dark edge first avoids it.
- Removing a part the subject is expected to have (an antenna, wings)
  fails: the part grows back.
- On flat paper styles the redrawn area can shift a few levels warmer.
- Recolouring a shaped object (a garment) also redraws its cut. Colour
  alone is better done by adjusting the pixels and then running Refine.

## The ControlNet weights

The union ControlNet (2.5 GB) is a support asset like the DMD2 LoRA
([model management](model-management.md)), downloaded once the user enables
the `replace` [feature](features.md). The first job that uses it loads it
from the cache; it then stays resident beside the checkpoint
([GPU memory](memory.md)) until it is released
([memory relief](memory-relief.md)). Besides Replace, only a Refine that
[asks for it](refine-controlnet.md) uses it. While the asset is not
downloaded, such a job ends with `asset_not_ready`, naming the asset.
