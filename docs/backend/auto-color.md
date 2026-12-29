# Auto-color

A redraw sees only the cropped extract, upscaled to about one megapixel. The
model drifts brightness and colour toward its own bias. Auto-color is a
post-process on the decoded redraw that puts the source's slowly varying light
and colour back and leaves everything the model added in fine detail.

## Request

Redraw submissions accept an optional boolean `auto_color`; a missing field
means off. It is rejected in generate mode (there is no source to anchor to).

## Algorithm

Runs on the extract and the decoded redraw, both at render size, as floats in
[0, 1]. No model is involved.

1. **Correction at a radius**: Gaussian-blur both images per colour channel
   (borders mirrored); the correction is blurred source minus blurred redraw.
2. **Automatic radius**: try 8, 12, 16, 20, 24, 32, 48 px and take the
   smallest whose correction is clean; the largest when none is.
3. **Clean means no edge**: a moved high-contrast edge leaves a halo in the
   correction. The ghost score is the 99th percentile of the gradient
   magnitude of the correction's luminance (0–255 per 10 px), ignoring a 40 px
   border. Clean is below 13.
4. **Apply**: redraw plus correction, clipped to [0, 1].

The correction covers the whole picture. The result is then pasted over the
extract by the redraw's paste weight
([masked redraw conditioning](generation.md#masked-redraw-conditioning)), so
preserved pixels stay bit-identical and the ramps blend the correction in.

## Where it runs

In the redraw job directly after the VAE decode, before the result is pasted.
Streamed previews are not corrected. Cancellation is checked before the step;
the step itself is not interruptible. The blur is numpy only: each axis is a
banded matrix product that folds mirrored borders into the weights.

## Known limits

- Sharper-than-radius content the model adds passes through unchanged.
- A low retain combined with a prompt that changes subject and light forces
  the source's light onto a subject drawn for other light (tint, ghosts); the
  radius then reaches the ladder's end. Turning the switch off is the remedy.
- Fine colour (eye colour) is not restored; a radius small enough would invite
  halos.
- Residue remains at low retain, and a faint tonal rectangle can show at the
  footprint edge where the feather is narrow.
- The ladder and threshold are tuned at retain 70 % with the 8-step schedule.
