# Single-Image Geometry (MoGe-3)

## Purpose

A flat sprite has no depth, so the canvas can only move, scale and rotate it
within the picture plane. The geometry endpoint estimates per-pixel 3D
structure from one raster, so the client can build a transient mesh of the
sprite and turn it in depth. The backend only answers geometry; meshing,
rendering and committing pixels belong to the client.

## Endpoint

`POST /geometry` — one raster, one coarse geometry, answered synchronously.

Multipart, following the `POST /segment` convention: a `params` JSON string
plus the `image` blob, an RGBA PNG of the sprite's raster.

- The model reads only the RGB channels, so pixels hidden under the sprite's
  mask still give it context. The alpha channel is used afterwards, to
  classify the mesh.
- `params` is optional and carries two knobs: `resolution_level` (0–9, default
  9, the model's token budget) and `refine` (0–8, default 3, sparse 3D
  refinement steps). Unknown fields are rejected.
- Each side must be at least 8 px.

The answer is JSON:

| Field                              | Meaning                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| `width`, `height`                  | grid vertices per row, and vertex rows                                       |
| `source_width`, `source_height`    | the uploaded raster's size                                                   |
| `intrinsics`                       | normalised 3×3 camera matrix of the source image                             |
| `points`                           | base64 float16, little endian, `(height, width, 3)`, camera space, Y up      |
| `cells`                            | base64 uint8, `(height − 1, width − 1)`, one classification flag per cell    |

Typed errors: 422 `invalid_params` for malformed params, an empty or
undecodable upload, or one that is too small; 503 `geometry_unavailable` when
the runtime or weights fail to load or run.

## Coordinates and grid

Points are in a right-handed camera space with X right, Y up, and the camera
at the origin looking down −Z: the model's own Y-down, Z-forward output with
Y and Z flipped. The intrinsics stay in the model's image convention (origin
top-left, normalised by the image size), so projecting a point with them
gives the position of its source pixel in the uploaded raster. Rendering the
points through that camera with an identity pose therefore reproduces the
source pixels.

The model predicts at the raster's full size. The answer reduces it to a
grid whose longest side is at most 512 vertices (never upsampled) by
sampling the pixel at each vertex's centre. Points are sampled, never
averaged: an average across a depth jump is a point on no surface. Geometry
stays coarse while the client keeps the texture at native resolution, so the
payload stays near 1.3 MB for a 512-vertex grid and sharpness is kept.

## Cell classification

Each 2×2 vertex cell gets one flag.

| Flag | Name        | Meaning                                                            |
| ---- | ----------- | ------------------------------------------------------------------ |
| 0    | keep        | a surface cell                                                     |
| 1    | cut         | spans a depth jump, or is floating debris                          |
| 2    | transparent | every corner has alpha 0: backdrop, never geometry                 |
| 3    | invalid     | a corner lies outside the model's own validity mask                |

The client decides what the flags mean: keeping cut cells stretches the
surface across a depth jump like a rubber sheet, dropping them leaves a hole.
Transparent and invalid cells are always dropped.

The cut rule is an edge-length rule made alpha-aware:

- An edge is long when its 3D length exceeds four times the median edge
  length. A cell is cut when any of its four sides or two diagonals is long.
- The median counts only edges between visible vertices (alpha above 0), so a
  large transparent backdrop cannot skew it, and a distant backdrop behind a
  cut-out never turns the object's rim into a wall.
- Edges that touch an invisible vertex never cut. The sprite's own alpha
  shapes the silhouette, and the depth at an invisible vertex is backdrop.
- Surface cells are grouped into patches that share a vertex. A patch with
  fewer than 100 triangles is debris from noisy depth and counts as cut, but
  the largest patch is never debris, so a small sprite is not erased.
- A cell whose corners are all transparent is flagged transparent first, so a
  cut-out region never reads as invalid or cut.
- Non-finite points are treated as outside the model's mask.

## Model

MoGe-3 ViT-G, the fp32 MLX conversion `mlx-community/moge-3-vitg-mlx-fp32`,
run through the `mlx-vlm` runtime (the `vlm` extra). It is a support asset
like the others (see [model-management](model-management.md)): the weights
file is sha-pinned, the small configuration files beside it are not. All of
it is downloaded once the user enables 3D Turn
([opt-in features](features.md)). `GET /models` reports it as `geometry`.
Because status polling checks the pin, a verified file is remembered by path,
size and modification time instead of being hashed again on every poll.

## Runtime

- The model loads on first use from the local snapshot, with no network
  access, and stays in memory until it is released
  ([memory relief](memory-relief.md)).
- Requests serialise behind one single-flight lock. Geometry is local
  compute, not a generation job: it never touches the one-generation-at-a-time
  rule, but waits when both do not fit in memory
  ([work at the same time](memory-relief.md#work-at-the-same-time)).
- A small result cache (four entries) is keyed by the sha256 of the uploaded
  image and the two parameters, so re-entering the tool on an unchanged
  sprite answers without running the model.
- After each run the MLX buffer pool is released, so the run's transient
  memory does not crowd out generation.

Measured on the development Mac (a 1264 × 1848 picture):

- Resident weights: about 5.0 GB. The transient peak during a run is about
  10.1 GB, released afterwards.
- First request, including the load: about 14 s. A warm request: about 5 s.
  Lowering `resolution_level` to 6 and `refine` to 1 did not make a run
  measurably faster, so the defaults stay at the model's maximum.
- The answer for that picture is about 1.3 MB.

The resident size is large next to the generation stack but fits a 48 GB
machine; a half-precision conversion would halve it and is the first thing to
evaluate if its size becomes a problem.
