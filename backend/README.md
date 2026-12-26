# MLX Draw Backend

Python/MLX generation backend for the MLX Draw canvas: text-to-image
generation and redraw with streamed previews, plus VLM describe and
captioning. Design docs live in `docs/backend/`, one concern per document.

All commands run through `uv run --directory backend ...`.

## Serve

`pnpm serve` (root) binds `127.0.0.1:8788` — the address the frontend and the
graphics preflight expect. To use the app from other devices on the network,
start both servers with `--host`:

```sh
pnpm serve --host
pnpm dev --host
```

`--host <address>` listens on that address only; `--port` and `--log-level`
(`debug` shows the app's own debug output) exist too. `--memory-budget 10.7`
makes the backend act like a 16 GB Mac
([memory relief](../docs/backend/memory-relief.md#the-budget)). Who may connect is
described in the [backend overview](../docs/backend/overview.md#who-may-connect).

The full serve surface (vlm + stt + segmentation) runs under Python 3.14,
because the `segmentation` extra (mlx-sam) is a Python-3.14-only package:

```sh
uv run --directory backend --python 3.14 --extra vlm --extra segmentation --extra stt python -m mlxdraw_backend
```

Other knobs (asset bootstrap, CORS origins, …) via `MLXDRAW_*` env vars.

## Tests

CPU-only suite (CI-safe):

```sh
uv run --directory backend pytest
```

The GPU/local subset additionally requires an installed checkpoint and runs
with `MLXDRAW_GPU_TESTS=1`:

```sh
MLXDRAW_GPU_TESTS=1 uv run --directory backend pytest -m gpu
```

The segmentation GPU test additionally needs the `segmentation` extra and a
3.14 interpreter:

```sh
MLXDRAW_GPU_TESTS=1 uv run --directory backend --python 3.14 --extra segmentation pytest -m gpu
```

The geometry GPU test needs the `vlm` extra and the cached MoGe-3 weights:

```sh
MLXDRAW_GPU_TESTS=1 uv run --directory backend --extra vlm pytest -m gpu tests/test_geometry_service_gpu.py
```

The inpainting GPU test needs no extra; it downloads the pinned LaMa weights
(204 MB) into the HF cache when they are absent:

```sh
MLXDRAW_GPU_TESTS=1 uv run --directory backend pytest -m gpu tests/test_inpainting_service_gpu.py
```

The Replace GPU test runs a small Replace redraw end to end with the DMD2
LoRA and the union ControlNet (downloaded into the HF cache once, 2.5 GB,
when absent). It uses the checkpoint named by `MLXDRAW_GPU_MODEL` (default
`sdxl-base-1.0`):

```sh
MLXDRAW_GPU_TESTS=1 MLXDRAW_GPU_MODEL=kandoo-juggernaut-xl-ragnarok \
  uv run --directory backend pytest -m gpu tests/test_replace_gpu.py
```

## Support assets

Fetch the non-checkpoint assets (DMD2 LoRA, TAESD preview decoder, CLIP
tokenizers, VLM, ASR, SAM 2.1 cut-out checkpoint) into the shared HF cache —
cache hits are free:

```sh
uv run --directory backend --extra vlm --extra segmentation python scripts/fetch_models.py
```

The `segmentation` extra (mlx-sam) is a Python-3.14-only package: serve,
test, or fetch the `/segment` surface under `--python 3.14 --extra
segmentation`.

`--offline-check` only reports cache state and exits nonzero when anything is
missing (setup-check gate). SDXL checkpoints are not fetched here — they are
installed through the catalog install endpoint.

## Local scripts (GPU, not CI)

- `scripts/smoke_txt2img.py` — end-to-end txt2img render through the real
  job path, prints the event timeline and writes the final PNG.

Each script documents its flags in `--help`.
