# SFW Screening

SFW mode screens a generation with a small NSFW image classifier so that
flagged pixels never leave the backend and a flagged result is never
delivered. It is a per-submission option (`sfw` on `POST /jobs`, default off
on the wire; the app sends it from its persisted setting, on by default).

## Detector

A ViT-tiny classifier (5.6M parameters, 384 px square input, two classes
`NSFW` / `SFW`, Apache-2.0) runs as an MLX port in fp16; the backend has no
torch at runtime. The port is checked against the published implementation:
logits agree to within 1e-2 and the decisions are identical. One call costs a
few milliseconds.

The weights are an essential support asset (`nsfw_detector`, pinned by
sha256) fetched by the startup bootstrapper right after the TAESD decoder, so
the small safety asset is ready long before the multi-gigabyte ones. Its
status is reported like every other support asset
([model-management](model-management.md)).

An image is scored by squashing it (bicubic) to 384 × 384 and reading the
softmax probability of `NSFW`. The detector measures agreement with its own
notion of NSFW, not ground truth, and sees TAESD previews, which are blurrier
than the sharp photographs it was trained on.

## What is screened

| Stage | When | Score | Action |
|---|---|---|---|
| source | redraw only, before any checkpoint work | ≥ 0.5 | job ends `blocked` (`source`) |
| preview | every step except the last (the last step is the final image) | ≥ 0.5 | the preview is blurred before it is encoded |
| step rule | the same per-step scores | ≥ 0.79 on 2 consecutive steps | job ends `blocked` (`step`) |
| final | after the last step, before `done` | ≥ 0.5 | job ends `blocked` (`final`) |

Screening runs at every step independent of the preview cadence, because the
streak rule needs consecutive steps; steps that are not previewed are scored
but never sent. The x0 decode is the preview decoder's, shared with the
preview of the same step, so the decoder is created whenever SFW is on. A
step that ends the job does not send its own preview.

A single high step followed by a clean step never terminates (early scores
can spike and fall back). Flagged finals the streak rule misses, and
borderline sources that redraw into flagged results, are caught by the final
check after a full render. Screening every step adds roughly 0.1 s per step
at 1 MP; an early stop at step 3 saves about 5 s of an 8-step render.

## Blurred previews

A flagged preview is blurred heavily in the backend and sent as a distinct
binary frame kind (`0x02`, a JPEG), so the client can label it without
trusting pixels. The job continues. The pictures of the
[live preview](live-preview.md) are blurred by the same rule.

## The `blocked` event

A terminating screen ends the job with a typed terminal text event, distinct
from `cancelled` (which stays user-initiated):

```text
blocked { code: "nsfw_blocked", stage: source | step | final, message }
```

`message` is the user-facing NSFW-protection text. Nothing is delivered: no
`done`, no final frame. Job state becomes `blocked`; the next submit finds
the backend idle.

## Failing closed

Under SFW the job loads the detector before anything else. If the asset is
not cached (not yet downloaded, failed) the job ends with the typed error
`sfw_unavailable`; it never generates unscreened. The loader never downloads
during a job. With `sfw` off the detector is never touched.
