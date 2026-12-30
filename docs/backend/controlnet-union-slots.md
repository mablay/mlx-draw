# ControlNet union: control-type slots

Reference for the union ControlNet checkpoint (the ProMax variant of the
`xinsir/controlnet-union-sdxl-1.0` repository). The model card has no
instructions for the advanced types; this document records what the upstream
inference code (the `xinsir6/ControlNetPlus` repository, `promax` folder)
defines, and what we observed.

## Slots

One checkpoint serves every condition type. Each type owns a slot; the active
slots are signalled to the network with a one-hot vector of length 8, and each
active slot carries its own condition image.

| Slot | Meaning |
|---|---|
| 0 | openpose |
| 1 | depth |
| 2 | scribble, HED, PidiNet, TED (soft or thick lines) |
| 3 | canny, lineart, anime lineart, MLSD (thin lines) |
| 4 | normal |
| 5 | segment |
| 6 | tile (deblur, variation, super resolution) |
| 7 | repaint (inpainting and outpainting) |

The slot list for ProMax comes only from a comment in the upstream inpainting
example; the model card gives no list. Slot 0 to 5 are the same as the
six-slot base model.

## Passing several conditions

- The type vector has one entry per slot, 1 for active and 0 otherwise.
- The condition list has one entry per slot: the image for active slots, a
  placeholder for unused ones. Unused slots are skipped by the network.
- Each active condition passes through a shared condition encoder and gets a
  learned embedding for its slot; the results are fused by a small transformer.
  The type vector is also embedded and added to the time embedding.
- Condition images are RGB in [0, 1], not normalised, at the canvas size.

## The repaint condition (slot 7), as upstream builds it

- The condition is the original image in pixel space with the region to repaint
  set to **0 (black) in all three channels**. It has no mask channel.
- The region comes from a mask of values 0 or 255. Upstream generates random
  strokes and rectangles; any binary mask works if the same pixels are zeroed.
- The mask is also passed to upstream's separate inpainting pipeline, which
  uses it only for a nine-channel inpainting UNet (mask and masked-image latents
  are concatenated into the UNet input). A four-channel text-to-image UNet, as
  we use, does not take the mask; it only enters through the condition image and
  through our own blending.
- Upstream samples with 30 steps and an ancestral Euler scheduler on the
  standard SDXL base; our distilled few-step checkpoint is a different regime.

## Observed in our setup

Scribble in slot 2 at 0.35 plus repaint in slot 7 at 0.25, 0.5 or 1.0, with the
repaint hole built from the repaint footprint and filled black or mid-grey,
on a distilled few-step checkpoint without an inpainting UNet:

- At most settings the scribble lines are painted into the picture as white
  outlines (a flat grey fill with outline at grey 1.0).
- The settings without outlines lose the sketched pose: the figure turns away.
- The subject did not fit the scene's light better than a small amount of
  retained background (Retain around 20 %) achieved.

So slot 7 is not useful for placing a sketched subject in this checkpoint. If it
is tried again, use it without the scribble in the same render, or with a much
smaller scribble scale, and compare against a small Retain.

Slot 7 alone, at strength 0.5 from full noise with a solid mask, is what the
Replace redraw uses; see [replace](replace.md).

The tile slot (6) alone, with the source as its picture, keeps the layout of a
Refine; see [Refine with the ControlNet](refine-controlnet.md).

## Sources

- Model card: huggingface.co/xinsir/controlnet-union-sdxl-1.0 (no slot list).
- Inference scripts: github.com/xinsir6/ControlNetPlus, the `promax` folder
  (inpainting, outpainting, tile deblur, tile variation, tile super resolution).
