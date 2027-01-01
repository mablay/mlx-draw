# Backend Overview

## Purpose

The backend is a purpose-built Python generation server for a single-user,
local drawing app. It runs inference on Apple Silicon with MLX and serves the
canvas app over HTTP and WebSocket: text-to-image generation and redraw —
both with streamed mid-step previews — plus vision-language auto-describe
and captioning.

## Tech stack

- **FastAPI + Pydantic** — HTTP endpoints, request/response schemas, typed
  error mapping.
- **MLX** — all inference math, running on Apple Silicon unified memory.
  Weights are lazy, mmap-backed MLX arrays that materialize on first use.
- **Vendored SDXL modules** — UNet, two CLIP text encoders (CLIP-L and
  CLIP-bigG), and the VAE live as MLX modules owned by the backend; the
  tokenizer (BPE ranks + vocab) is likewise vendored.
- **TAESD preview decoder** — a small MLP-style decoder that turns sampler
  latents into per-step preview images cheaply.
- **DMD2 few-step LoRA** — a LoRA that makes the SDXL UNet produce usable
  images in 4-8 steps.
- **MLX VLM (Qwen3.5)** — the describe/caption model, co-resident in the
  same process as the generation pipeline.

## Process topology

One `uvicorn` process. `pnpm serve` binds `127.0.0.1:8788` — the address
the frontend and the graphics preflight expect; `--host` and `--port` change
it. It is a single-user local app: no queue, no auth. The frontend dev server does not proxy the
backend: in dev the app reaches this process directly at the page host on
the configured backend port (default 8788, per the frontend's
`VITE_BACKEND_PORT`).

The backend enforces **one generation in flight app-wide**: a second submit
while a job is active is rejected with a typed 409.

App-wide singletons — settings and the model manager — are created once at
app creation and owned by the app. The job manager is the only component
that touches both the HTTP/WebSocket surface and the generation pipeline;
pipeline and model code never import the API layer.

## Who may connect

By default only this computer. `pnpm serve --host` together with
`pnpm dev --host` opens the app to the network: every device there can then
use it, without a login.

CORS allows the ports 5170 to 5179 on any host name. That covers both cases,
and several frontends at once: Vite takes the next port when 5173 is in use. It is configurable, see [configuration](#configuration).

## Features served

- **Generate** (text-to-image): prompt → image, streaming per-step previews.
- **Live preview**: rough pictures of a prompt that is still being typed. See
  [live preview](live-preview.md).
- **Redraw**: a canvas extract is re-rendered at high fidelity; the server
  applies full-coverage feathered edges and optionally starts denoising at a
  later step. Its Replace variant draws the change mask's area anew with the
  union ControlNet's repaint control. See [replace](replace.md).
- **SFW screening**: an optional NSFW detector screens a job's redraw
  source, previews and final image. See [sfw-screening](sfw-screening.md).
- **Describe / caption**: VLM endpoints answering a question about an image
  or producing a caption in a requested length variant.
- **Magic Mask** (`POST /segment`): prompt-set entity segmentation over a
  flattened scope raster (SAM 2.1 small) — points with include/exclude
  labels, re-applied in full on every request; answers the soft mask, the
  crop box, and the coverage ratio synchronously. See
  [segmentation](segmentation.md).
- **Object removal** (`POST /inpaint`): fills a hole in a picture from its
  surroundings with Big-LaMa, answered synchronously as a PNG; the
  frontend's Magic Mask Remove and Isolate blend it into a patch sprite.
  See [inpainting](inpainting.md).
- **3D Turn** (`POST /geometry`): single-image geometry (MoGe-3) of a
  sprite's raster — a coarse grid of camera-space points, the intrinsics, and
  a per-cell classification against the sprite's alpha, answered
  synchronously. See [geometry](geometry.md).

## HTTP API surface at a glance

| Endpoint                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                       | Liveness: status, backend version, compute device, loaded checkpoints, active job id (if any).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /models`                       | Local model state — fast and offline-safe. Returns locally present checkpoints (models root + HF cache) with architecture classification, per-asset support-asset status (`ready`/`downloading`/`failed`/`missing` reflecting the startup bootstrap), disk usage, which catalog entries are installed, the models root, the checkpoint LRU cap, and the size contract. Never performs a network request.                                                                                                                                                                                                                                                               |
| `GET /models/catalog`               | The remote catalog for the model picker: one HF provenance request lists models whose declared base model is SDXL, and a local compatibility pass drops ControlNets, LoRAs, VAEs, GGUF quantizations and marks probable distilled few-step checkpoints with a warning (they stay selectable). Cached in memory and on disk; the last refresh is served offline, a bundled snapshot is the fallback. No per-file network work at listing time. Optional `search` (Hub substring match on repo ids) and `cursor` (opaque next-page token) bypass the cache and answer from a live Hub call; every response carries `next_cursor` for pagination (null on the last page). |
| `GET /models/catalog/{id}`          | Per-candidate verification: one small ranged request reads only the safetensors header to confirm the architecture, detect embedded LoRA/embedding weights, and capture the sha256 content hash as the download pin. Non-SDXL headers refuse with a typed error before anything large is downloaded.                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /models/catalog/{id}/install` | Explicit installation of a verified catalog entry: the sha-pinned download into the shared HF cache, idempotent (no-op when already installed). It answers at once; the download runs in the background, one at a time, with its progress in `GET /models`. The only path that touches weight bytes; job submission never downloads — submitting a not-installed checkpoint id is a typed error.                                                                                                                                                                                                                                                                                                                                                                   |
| `DELETE /models/{id}`               | Removes an installed HF-cache catalog checkpoint, blobs included, and answers with the freed bytes. Models-root files are user-managed and answered with a typed read-only error; support assets are not deletable (they re-download on demand).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /features/enable`            | Enables opt-in features: remembers them and queues their model downloads in the background; answers at once with every feature's status, download size and progress. See [features](features.md). |
| `POST /jobs`                        | Submit a generation job (multipart: params JSON + the extract PNG for redraw). Returns the job id. 409 if a job is active; typed 422 for bad params, unsupported architecture, or size-contract violations.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `WS /jobs/{id}/stream`              | Event stream for one job: per-step progress, binary JPEG preview frames, completion with the final image, typed errors. The client sends a cancel message; the server acknowledges.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `WS /live-preview`                  | Rough pictures of a prompt that is still being typed: each message is a generate request, the newest wins. See [live preview](live-preview.md). |
| `POST /describe`                    | VLM: image + question → answer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /caption`                     | VLM: image + length variant (short/normal/detailed) → caption.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /segment`                     | Entity-mask segmentation: multipart image (the caller's flattened scope raster) + a prompt set of labeled points → soft mask PNG, crop box, coverage. Typed 422 for malformed params, 503 for a failed SAM runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /inpaint`                     | Object-removal fill: multipart image + mask of the same size (every pixel above 0 is hole) → the filled RGB PNG at the uploaded size, pixels outside the hole unchanged. Typed 422 for malformed uploads, 503 while the LaMa weights are missing or fail to load.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /geometry`                    | Single-image geometry: multipart RGBA image + optional inference params → grid size, intrinsics, base64 float16 points and uint8 cell flags. Typed 422 for malformed params or uploads, 503 for a failed MoGe runtime. |

## Error philosophy

Errors are typed and human-readable; there are never silent fallbacks or
silent rescales. Examples:

- Unsupported checkpoint architecture → typed error naming the detected
  architecture (the backend serves SDXL base checkpoints only).
- Bad request params → typed validation errors.
- Size-contract violations → typed 422 `invalid_dimensions` with the reason.
- A second submit while a job is active → 409.
- Corrupted or substituted downloaded files are removed and reported rather
  than loaded.

Each generation also returns per-encoder token counts (CLIP-L and CLIP-bigG)
so the frontend can surface prompt overflow.

## Configuration

Every knob is an environment-variable override over a sane local default, so
starting the server through `pnpm serve` needs no env vars.

- `MLXDRAW_HOST` (default 127.0.0.1) and `MLXDRAW_PORT` (default 8788) —
  the address to listen on; the `--host` and `--port` flags win.
- `MLXDRAW_MODELS_ROOT` — the checkpoint/LoRA root; may point at an existing
  model directory.
- `MLXDRAW_CHECKPOINT_LRU_CAP` — how many SDXL checkpoints stay heap-resident
  (default 2).
- `MLXDRAW_BOOTSTRAP_ASSETS` — set `0` to skip the startup support-asset
  bootstrap thread (tests, offline setups).
- `MLXDRAW_FEATURES` — the file that remembers the enabled opt-in features
  (default `~/.mlx-draw/features.json`).
- `MLXDRAW_TAESD_NPZ` — path of the TAESD preview decoder weights (a
  gitignored runtime cache; the HF-published safetensors is the production
  source).
- `MLXDRAW_CORS_ORIGINS` — comma-separated list of allowed web origins;
  `MLXDRAW_CORS_ORIGIN_REGEX` — a pattern for further ones.

Model residency and acquisition are described in
[model-management](model-management.md); the size contract in
[size-contract](size-contract.md); the job protocol in
[job-lifecycle](job-lifecycle.md); generation internals in
[generation](generation.md); checkpoint loading in
[checkpoint-loading](checkpoint-loading.md); the VLM in [vlm](vlm.md); GPU
memory footprint and reload costs in [memory](memory.md); when models are
released in [memory relief](memory-relief.md).
