# Auto-color

A redraw sees only the cropped extract, upscaled to about one megapixel. The
model drifts brightness and colour toward its own bias, and it reads haze or
tinted light as something to remove or exaggerate. Auto-color surrounds the
model with two steps: it shows the model a clear, neutral picture, and it
gives the result the source's colours again, area by area.

## Request

Redraw submissions accept an optional boolean `auto_color`; a missing field
means off. It is rejected in generate mode (there is no source to anchor to)
and by Replace, which draws new content.

## Before the model: full contrast

Haze lifts the blacks, and coloured light shifts whole channels. Each colour
channel of the extract is stretched on its own: the range between its darkest
and brightest 0.5 % is spread to 94 % of the scale and centred. The stretch
is at most threefold, so a flat picture does not turn into amplified noise.
A picture that already has full contrast hardly changes.

After the correction below, the stretch is undone and the haze or tint is
back. Small lights and shadows can lie beyond the stretched range, such as a
lamp in fog. What was cut off there is added back where the redraw also
reaches the end of the scale.

## After the model: correction by area

Runs on the stretched extract and the decoded redraw, both at render size.

1. **Simplify**: a median over 36 px removes small features from both
   pictures and keeps large outlines sharp. A new small feature therefore
   takes the correction of its surroundings and keeps its own colour.
2. **Drift**: simplified source minus simplified redraw, in 8 px cells.
3. **Average by area**: each cell averages the drift of nearby cells (24 px)
   that have a similar colour in the redraw. Large differences hardly count:
   they are changed content, such as a moved outline, and not drift. Where
   nearly nothing is comparable, the correction fades out.
4. **Apply**: each pixel takes the correction of the surrounding cells that
   share its colour, so the correction ends at the outlines.

An average that ignores outlines spreads one side's correction to the other,
which shows as a halo; averaging by area avoids that.

The result is pasted over the original extract by the redraw's paste weight
([masked redraw conditioning](generation.md#masked-redraw-conditioning)), so
preserved pixels stay bit-identical and the ramps blend the correction in.

## Where it runs

The stretch is applied before the VAE encode; the
[latent cache](job-lifecycle.md#latent-cache) keeps stretched and plain
encodes apart. The correction runs directly after the VAE decode and takes
about a second at one megapixel. Cancellation is checked before it; the step
itself is not interruptible. Both steps are numpy only.

Streamed previews and [SFW screening](sfw-screening.md) see the picture with
the stretch undone but without the colour correction.

## Known limits

- The prompt should not mention haze or fog that the source already has: the
  model sees a clear picture and would draw the haze a second time.
- When one colour fills the picture because the object has it, such as moss,
  the stretch takes it for tinted light. The result's colour is then slightly
  further from the source than without the stretch.
- One stretch covers the whole picture, so haze that is much thicker in one
  part is only partly taken out.
- In smooth haze a very faint edge (about 3 of 255 levels) can remain at the
  border of the redrawn area.
- A low retain combined with a prompt that changes subject and light still
  draws the colours toward the source. Turning the switch off is the remedy.
- Fine colour, such as eye colour, is not restored.
- It restores colour, not sharpness: how crisp the result is depends on
  retain.
