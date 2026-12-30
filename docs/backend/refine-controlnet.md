# Refine with the ControlNet

Refine moves and reinvents shapes, the more the lower Retain is. A redraw can
ask for the union ControlNet to hold the layout of the source: outlines, pose
and expression then stay in place even at Retain 0, while the details are
drawn anew.

## Request

The optional field `controlnet` of a Refine job:

- `type`: `tile`, the ControlNet's [tile slot](controlnet-union-slots.md).
- `strength`: how strongly it guides, above 0 and up to 1.5.
- `end_at`: the share of the steps it runs in, above 0 and up to 1. Counting
  from 0, step i runs with it while i / steps < `end_at`: with 0.5 the first
  four of eight steps. Later steps are free to change details. The first step
  always runs with it.

All three are required when the field is there. Retain, steps and auto-color
work as without it. Text-to-image and [Replace](replace.md), whose recipe is
fixed, reject the field with a typed 422.

Without the field, Refine never loads the ControlNet, plans no memory for it
and does not need it downloaded.

## What the ControlNet sees

The same picture as the model: the extract, at full contrast with
[auto-color](auto-color.md). With the plain extract, the two would disagree
about brightness and colour.

It guides the whole frame. Parts of a soft mask that
[join late](generation.md#masked-redraw-conditioning) can start when the
ControlNet is already off: with `end_at` 0.5 that is the half of the mask's
range below one half.

## Weights and memory

The weights are those of [Replace](replace.md#the-controlnet-weights). They
are read after the source is encoded and can be released before the decode.
The job [plans its memory](memory-relief.md#the-budget) with them. While they
are not downloaded, a job with the field ends with `asset_not_ready`; it never
runs without them and never starts the download.

A step takes about 1.5 times as long with the ControlNet as without. At
1024 x 1024, eight steps take 7.6 seconds without it and 11.2 seconds with it
in every step.
