# Live Preview

While the user types a Generate prompt, the backend draws rough pictures of
what the prompt would give. They are for looking at only: nothing is stored,
and a later generation is the same with or without them. What the app does
with the pictures is described in the
[frontend's live preview](../frontend/live-preview.md).

## The picture

Two steps on a small latent, decoded by the TAESD preview decoder:

- **Small latent**: about 384 × 384 px of area at the aspect of the final
  picture, its sides multiples of 32 px. Below this size objects fall apart.
- **Told the final size**: the size conditioning names the final picture, not
  the small one.
- **Timesteps 999 and 249**, with the same few-step LoRA as a generation and
  guidance 1. The first step alone gives a soft but readable picture; the
  second sits low, so it cleans that picture up instead of drawing another.
- **The final picture's own noise**: the same seed draws the same noise at the
  final size, which is then averaged down and scaled back to independent unit
  noise. Both pictures start from the same coarse pattern, so their layouts
  resemble each other. They are not equal: a small latent places things
  differently.

Effort and the sampling schedule of the request have no influence.

## The connection

`WS /live-preview` stays open while the user types. Each client message is the
`params` JSON of a generate submission (`POST /jobs`). The newest message
replaces every one that has not started yet; there is no queue.

The server answers with the preview frames of the
[job stream](job-lifecycle.md): one JPEG after each step, its kind byte `0x00`,
or `0x02` when SFW screening blurred it. Anything that goes wrong is a text
event, and the connection stays usable:

```text
error { code, message }
```

Closing the connection ends the preview at the next step boundary.

## Keeping up with typing

The first step is always finished and sent, so a picture also appears while the
user types without a pause. The second step runs only if no newer message has
arrived meanwhile. So the picture follows the typing at the speed of one step,
and turns clean when the user pauses.

## Beside generation jobs

A [generation job](job-lifecycle.md) always goes first. No preview starts while
one runs, and a running preview ends at the next step boundary when one is
submitted. A preview request that meets a job is dropped without an answer.

Previews use what the jobs use: the same checkpoint with its merged LoRA, the
same prompt cache, and the same [memory plan and turn-taking](memory-relief.md).
The first preview may therefore have to load the checkpoint, which the next
generation then finds ready. They never start a download of a checkpoint: one
that is not installed is an error.

## Screening

With `sfw` set, every picture is scored before it is sent, and a flagged one is
blurred ([SFW screening](sfw-screening.md)). A single flagged picture does not
end the preview, because the next text may be harmless. Without the detector
nothing is rendered, and the answer is the error `sfw_unavailable`.
