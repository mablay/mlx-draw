# Entity-Mask Segmentation (SAM 2.1, prompt sets)

## Endpoint

`POST /segment` — one prompt set, one entity mask, answered synchronously.

Multipart, following the `POST /jobs` convention: a `params` JSON string
plus the `image` blob — a PNG of the caller's raster. The endpoint is
resolution-agnostic; the frontend posts its ~1MP flattened scope composite.

The params carry the full prompt set:

```json
{"points": [{"x": 0.5, "y": 0.5, "label": 1}, {"x": 0.2, "y": 0.7, "label": 0}]}
```

- coordinates are normalized to the uploaded image (0 = left/top edge,
  < 1 = inside);
- `label` uses SAM's convention: 1 = include, 0 = exclude;
- at least one point is required, and every point must sit inside the
  image;
- `first_candidate` (optional, 0–2) is the index of the candidate the user
  chose for the first point, in the order the one-point answer lists them.
  It seeds the mask prior for later points; an out-of-range index is a 422
  `invalid_params`;
- `matte` (optional, default false) answers the chosen candidate with real
  alpha instead of the binary mask (see [soft matte](#soft-matte)).

There is no box prompt and no incremental session state: every call resets
the decoder and re-applies the whole set, so the answer is always exactly
what the current points produce.

The answer carries a list of candidate masks and the index of the default
one. A one-point set answers all of SAM's three candidates, ordered small →
large by binary coverage; a multi-point set answers a list of one. The
top-level fields repeat the default candidate, so a caller that ignores the
list still gets one complete answer. Every candidate carries:

- the soft mask as a grayscale PNG data-URL at the image's full resolution
  (255 = entity, a ~2 px ramp down to 0 at the boundary — the 0.5 level
  sits on the binary edge; with `matte` the chosen candidate carries real
  alpha instead);
- the mask's bounding box grown by a small crop padding and clamped to the
  image bounds — the rectangle the frontend builds the cut-out sprite from;
- the binary coverage ratio — informational, returned for observability,
  never judged;
- the decoder's predicted IoU as its score.

## Model

Meta SAM 2.1, tier small, MLX-native port
(`avbiswas/sam2.1-hiera-small-mlx`). Proven for point → entity-mask
segmentation; the image encode takes ~0.2 s per image and a decode a few to
a few tens of milliseconds. The checkpoint resolves through the same
sha-pinned HF support-asset path as every other support asset (see
[model-management](model-management.md)): it is a startup-bootstrap download,
reported in `GET /models`' support-asset status, with no user choice and no
catalog entry. The runtime sits behind one service seam, so the model is
swappable without design change (SAM 3 would add text prompts).

Background-removal models (BiRefNet/RMBG) are deliberately not used: they
find the dominant subject of a frame, not the entity a user chose.

## Mask selection

Prompts run through SAM's single-image decoder on the cached encoding; the
video tracker and its memory are not involved.

- **One point** is ambiguous — it could mean a part, a sub-object, or the
  whole object. The decoder produces its three ambiguity candidates and all
  of them are answered, sorted small → large. The default is the **largest
  candidate**, the whole object: the most confident candidate in a cluttered
  scene is usually a part (a skirt, a leaf). On thin objects the largest
  candidate can include background; the user steps down to a smaller one.
  The client can switch candidates locally without another request.
  Measured at about 1 MP: three candidates cost about 70 ms for the decode
  and feathering plus about 10 ms to encode the three PNGs (roughly 40 KB
  in all), so every response carries the full list.
- **Two or more points** disambiguate the intent, so the decoder answers
  with its single-mask output, the output SAM is trained to use for
  multi-point prompts. The mask is built by **replay with a prior**: the
  first point is decoded with its three candidates, the chosen candidate's
  low-resolution logits are fed back to the decoder as the previous mask
  for the first two points, that result for the first three, and so on. The
  user's chosen scale therefore survives later points, and each correction
  refines the mask instead of re-deciding it. A request costs one decode
  per point; intermediate steps stay at the decoder's low resolution and
  only the final mask is upsampled. At ten points the decode took roughly
  65–220 ms at about 1 MP, so no cache of intermediate logits is kept. The
  answer is still a pure function of the request, so removing a point or
  flipping a label just works.
- Candidates are ordered by their positive-logit area at the decoder's low
  resolution, so the order the client sees and the order `first_candidate`
  indexes are the same. When no choice is sent the largest is used.

## Runtime

- Weights lazy-load on first use and stay heap-resident (fine alongside the SDXL checkpoint stack; the encode peaks
  near 3.5 GB); the first prediction of a session
  pays the one-time load, later ones are fast.
- The image encoder runs once per image; encoded features are kept in a
  small LRU cache (four entries) keyed by the content blob's sha256, so
  repeated predictions on the same (unchanged) raster skip the ~0.2 s
  encode and answer with a decode only. A refinement loop rides this cache: the
  scope composite is encoded once per session, and each point change
  re-runs only the lightweight decoder.
- Requests serialize behind a single-flight lock. Segmentation is local
  compute, not a generation job: it never touches the
  one-generation-at-a-time rule, and it is allowed while a generation job
  runs.
- The runtime library is pinned (`mlx-sam`); the checkpoint needs the
  runtime's Python ≥ 3.14 environment extra.

## Soft matte

A segmentation model answers "belongs to the object", not alpha, so hair,
fur and motion blur come out hard-edged. With `matte: true` the chosen
candidate is passed to a matting model that reads the image and the
candidate's binary mask and writes alpha at the image's resolution. The
matting model is its own sha-pinned support asset (ViTMatte-S), reported in
`GET /models`.

The matting model is ViTMatte-S (a ViTDet-S backbone with windowed and
global attention and a convolutional detail-capture decoder), ported to MLX.
It reads the published safetensors directly, folds batch normalization into
the convolutions at load, and takes the normalized image plus a trimap as a
fourth channel, padded to a multiple of 32. Its alpha matches the reference
implementation on the CPU to within 1e-4. A 768 × 1024 matte takes about
135 ms on the development Mac; the global attention blocks dominate the
~2.5 GB peak, which is transient.

- The trimap comes from the final binary mask: known foreground by
  erosion, known background by dilation, and an unknown band centred on the
  mask edge. The band is 40 px for a crop whose longest side is at the 1024 px
  cap and scales down with smaller crops (never below 6 px).
- Only the box around the mask, grown by the band, is matted; its longest
  side is capped at 1024 px and the alpha is resized back. Alpha is 0
  outside the box and 1 in the known foreground, so the matte never leaves
  the user's selection by more than the band.
- Coverage and the crop box are measured on the alpha above 0.5, so they
  describe the solid part of the entity, as for the binary mask.
- Only the chosen candidate is matted; the other candidates keep the
  binary mask with its short ramp. Without the flag nothing changes, which
  keeps hover and live clicks at decode speed.
- If the matting model is missing or fails, the answer is the binary mask.
  A matte request is never refused.
- Foreground color is not estimated: background spill in hair stays in the
  pixels. Surfaces do not become translucent; only the outline is soft.

## Results are never refused

There is no acceptance band and no degenerate-result error: a prompt set
that selects almost nothing, or everything, still answers with its mask and
coverage. Judging the selection is the user's call, made against the live
preview — the frontend's refinement loop exists precisely so a wrong mask
is corrected with another point instead of refused.

## Errors

- 422 `invalid_params` — malformed blobs or params: an empty point set, a
  label other than 0/1, a point outside the image.
- 503 `segmentation_unavailable` — the SAM runtime or checkpoint fails to
  load or run.
