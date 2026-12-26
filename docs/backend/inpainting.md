# Inpainting (Big-LaMa object-removal fill)

The backend fills a hole in a picture from its surroundings, so that an
object can be removed. The frontend sends the picture and the hole and
blends the answer back into the canvas itself.

## The model

The fill model is Big-LaMa, a dedicated inpainting network: one forward
pass and no diffusion. Its convolutions mix local detail with a global
branch that works on the picture's frequency spectrum, which lets it
continue regular structure (plank lines, stripes, tiles) across the hole.

- **Weights:** `mlx-community/LaMa-fp32`, one 204 MB safetensors file in
  MLX layout. It is a support asset, pinned by sha256 and downloaded by the
  startup bootstrap (see [Model Management](model-management.md)).
- **Precision:** fp32 only. Half precision breaks the network's Fourier
  convolutions, and bf16 weights tint large fills pink. The loader refuses
  any tensor that is not fp32.
- **Cost:** about 0.5 s for one megapixel on Apple silicon. The forward
  pass is evaluated stage by stage, which keeps the peak memory under 2 GB.
  Building the whole pass as one graph would peak at about 3 GB.
- **Residency:** the weights load on the first fill and then stay in
  memory until they are released ([memory relief](memory-relief.md)). Fills run one at a time behind a lock.
- **Behaviour:** the network never invents a new object. When it fails,
  it fails as a smear or a soft, slightly blurry patch. Open water, busy
  repeating patterns and very large holes are its weak cases.
- **Licence:** the code and weights are Apache-2.0 (Samsung Research). The
  network was trained on the Places2 photo set, whose terms cover research
  and teaching use.

## The fill

A fill takes an RGB picture and a hole of the same size. It answers the
same picture with the hole filled.

- Pixels outside the hole come back exactly as sent. A caller can blend the
  answer through any fade that is zero outside the hole without touching
  the rest of the picture.
- The network sees the picture with the hole blanked out, plus the hole
  itself as a fourth channel.
- Up to about one megapixel the network runs at the picture's own
  resolution. A larger picture is scaled down for the run, and the fill is
  scaled back up to the picture's size. A fill is soft anyway, so the
  scaling costs little.
- Every side is padded by reflection up to a multiple of 8, and to at
  least 32 pixels, because the network halves the resolution three times.
  The padding is cropped off again before answering.

What goes into the hole is the caller's decision. Two rules from testing
decide whether a removal looks clean:

- **The hole must reach past the object's edge.** A segmentation mask that
  hugs the object leaves a rim of the object's own edge pixels outside it,
  and the network copies that rim back into the fill. Growing the hole by
  about 3 % of the object's longer side fixed this in every test case.
- **Shadows and reflections belong in the hole.** If they are left out,
  they leave a dark smudge where the object stood.

How much picture surrounds the hole barely matters. Context of 1×, 1.5×
or 2.5× the object's size made no visible difference.

## The route

`POST /inpaint`: one fill, answered synchronously. It is local compute,
not a generation job. It runs beside a generation when both fit in memory
([work at the same time](memory-relief.md#work-at-the-same-time)).

The request is multipart:

- `image`: PNG or WebP. Any alpha channel is dropped.
- `mask`: an image of the same size. An alpha-bearing mask is read by its
  alpha (the frontend's real-alpha masks), anything else by its luminance.
  Every pixel above 0 is part of the hole.

The answer is the filled picture as an RGB PNG at the uploaded size
(`image/png`).

Typed errors:

| Status | Code | When |
|---|---|---|
| 422 | `invalid_params` | an empty or undecodable upload, a mask whose size differs from the image's, a mask with no hole, or a picture over 16 megapixels |
| 503 | `inpainting_unavailable` | the weights are not downloaded yet, or the model fails to load or run |

While the startup bootstrap is still downloading the weights, a fill is
refused as unavailable instead of downloading inside the request. The
frontend reads the `lama` entry of the support-asset status in
`GET /models` to know when fills are possible.
