# Live Preview

In Generate mode the canvas shows a rough picture of the prompt while the user
types it. The first version appears within a fraction of a second and turns
clean when the user pauses. It answers "is this going where I want?" before a
generation is started. How the pictures are made is described in the
[backend's live preview](../backend/live-preview.md).

## Not part of the document

The picture is an extra image above all sprites, at the place the result will
take: the selected sprite's position, size and rotation. It is never written
into a sprite, so there is no history entry, and it is not saved or exported. It
does not take clicks.

## When it starts

Only when the user edits the prompt by typing or by voice. Selecting a sprite
or describing it with ✨ shows nothing, because the picture would cover the
sprite unasked. A space at the end of the prompt does not ask again. Once a
picture belongs to the sprite, a new seed or model renews it.

It needs what Generate needs: the Generate tool and mode, exactly one sprite,
and a model. While a generation runs, typing asks for nothing.

## When it ends

- The tool, the mode or the selection changes.
- The prompt becomes empty.
- SFW mode changes: the picture was made under the other setting.
- Esc ([cancelling running work](./hotkeys.md#cancelling-running-work)). The
  next edit brings it back.
- The switch is turned off.

## The switch

**Live preview** is a switch in the [Generation Panel](./panels.md), shown in
Generate mode only, on by default and remembered. When there is no clear
picture, its label turns amber and its tooltip says why: the backend's error, or
"Hidden by SFW mode" for a blurred picture.

## Same seed

A preview and the submission that follows it use the same seed, so that their
layouts resemble each other. For a fixed or an increment seed this follows from
the form. A random seed is drawn ahead of time: previews show it, the next
submission takes it, and then a new one is drawn. Apart from this, a submission
knows nothing of the preview.

## After the submission

The picture moves to the new pending sprite and covers its blurred placeholder
until the job delivers its first own preview. Without a picture, the placeholder
shows as usual ([job effects](./job-effects.md)).
