"""Encode-cache determinism on a real redraw render (GPU, local).

A cached-latent render must be indistinguishable from a fresh-encode render:
the composite encode is deterministic in the decoded extract pixels, so the
identical resubmit's cache hit produces a bitwise-identical final PNG.

Runs the real JobManager path (in-flight loader, LoRA off, fp16-VAE, real
schedule) against an installed SDXL checkpoint; skipped unless
`MLXDRAW_GPU_TESTS=1` (needs Apple-silicon GPU + the installed checkpoint).
"""

import io
import os

import numpy as np
import pytest
from PIL import Image

from mlxdraw_backend.core.jobs import GenerationParams, JobManager
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.manager import ModelManager

pytestmark = pytest.mark.skipif(
    os.environ.get("MLXDRAW_GPU_TESTS") != "1",
    reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1 and an installed checkpoint",
)

WIDTH, HEIGHT = 512, 512  # 0.25 MP — inside the size contract, cheap on GPU


def _synthetic_extract(width: int, height: int) -> bytes:
    """Deterministic gradient scene."""
    x = np.linspace(0, 1, width, dtype=np.float32)[None, :]
    y = np.linspace(0, 1, height, dtype=np.float32)[:, None]
    img = np.stack(
        [
            0.2 + 0.6 * x * np.ones_like(y),
            0.3 + 0.4 * y * np.ones_like(x),
            0.4 + 0.3 * (1 - y) * np.ones_like(x),
        ],
        axis=-1,
    )
    buf = io.BytesIO()
    Image.fromarray((img * 255).astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


def _drain(job) -> tuple[dict, bytes]:
    """Collect a finished job's done metadata + final PNG frame.

    The final frame follows the `done` text event on the queue, so the loop
    only stops once both are in hand.
    """
    done = None
    final = None
    while True:
        kind, payload = job.events.get()
        if kind == "bytes":
            if payload[0] == 1:
                final = payload[1:]
        elif payload["type"] == "error":
            raise AssertionError(payload)
        elif payload["type"] in ("done", "cancelled"):
            done = payload
        if done is not None and final is not None:
            break
    assert done is not None and final is not None
    return done, final


def test_latent_cache_hit_is_bitwise_identical():
    """Identical resubmit: the composite encode hits the cache and the cached
    latent path renders bitwise-identically to the fresh-encode path — the
    encode is deterministic in the decoded extract pixels, and a hit must be
    indistinguishable from a miss in the final image."""
    settings = Settings.from_env()
    jobs = JobManager(ModelManager(settings))
    params = GenerationParams(
        mode="redraw",
        model=os.environ.get("MLXDRAW_GPU_MODEL", "sdxl-base-1.0"),
        prompt="a photorealistic golden retriever lying on a couch",
        negative="",
        seed=1234,
        schedule_kind="normal",
        steps=4,
        timestep_offset=0,
        slope=1.0,
        lora_asset=None,
        lora_strength=None,
        width=None,
        height=None,
        feather=None,
        start_sigma=None,
        preview_steps=(),
    )
    extract = _synthetic_extract(WIDTH, HEIGHT)
    job1 = jobs.submit(params, extract)
    done1, frame1 = _drain(job1)
    assert done1["encode_cache"] == "miss"
    job2 = jobs.submit(params, extract)
    done2, frame2 = _drain(job2)
    assert done2["encode_cache"] == "hit"
    assert frame2 == frame1  # cached latent path == fresh-encode render
