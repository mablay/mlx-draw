"""A real Replace redraw end to end (GPU, local, real weights).

Runs the real JobManager path (in-flight checkpoint, DMD2 merge, the union
ControlNet from the HF cache, the app's 8-step exponential schedule) on a
small synthetic scene with a frontend-style change mask: a solid square plus
a margin fading to 0. Checks the contract, not the content:

- pixels where the mask is 0 come back exactly as sent;
- the solid area is drawn anew (it differs clearly from the source) and is
  not the black hole the ControlNet sees;
- the fade margin moves away from the source by at most its weight.

Skipped unless `MLXDRAW_GPU_TESTS=1`; the checkpoint comes from
`MLXDRAW_GPU_MODEL` (default `sdxl-base-1.0`) and the ControlNet weights
are downloaded into the HF cache once when absent
(`MLXDRAW_GPU_TESTS=1 uv run --directory backend pytest -m gpu tests/test_replace_gpu.py`).
"""

import io
import os

import numpy as np
import pytest
from PIL import Image

from mlxdraw_backend.core.jobs import GenerationParams, JobManager
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.assets import CONTROLNET_SPEC, ensure_asset
from mlxdraw_backend.models.manager import ModelManager

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("MLXDRAW_GPU_TESTS") != "1",
        reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1 and an installed checkpoint",
    ),
    pytest.mark.gpu,
]

SIZE = 512  # 0.25 MP: inside the size contract, cheap on the GPU
SOLID = (176, 336)  # the selection, a square in the middle
MARGIN = 8  # the frontend's fade outside the selection, in px


def _scene() -> np.ndarray:
    """A smooth gradient: any redrawn pixel differs from it visibly."""
    x = np.linspace(0, 1, SIZE, dtype=np.float32)[None, :]
    y = np.linspace(0, 1, SIZE, dtype=np.float32)[:, None]
    rgb = np.stack([0.2 + 0.6 * x + 0 * y, 0.3 + 0.4 * y + 0 * x, 0.5 + 0 * x * y], axis=-1)
    return (rgb * 255).astype(np.uint8)


def _mask() -> np.ndarray:
    """The selection at 255, a linear fade to 0 across MARGIN px outside it."""
    a, b = SOLID
    yy, xx = np.mgrid[:SIZE, :SIZE]
    dx = np.maximum(np.maximum(a - xx, xx - (b - 1)), 0)
    dy = np.maximum(np.maximum(a - yy, yy - (b - 1)), 0)
    outside = np.maximum(dx, dy).astype(np.float32)
    return np.round(np.clip(1 - outside / (MARGIN + 1), 0, 1) * 255).astype(np.uint8)


def _png(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def _final(job) -> bytes:
    done = final = None
    while done is None or final is None:
        kind, payload = job.events.get()
        if kind == "bytes":
            if payload[0] == 1:
                final = payload[1:]
        elif payload["type"] in ("error", "cancelled"):
            raise AssertionError(payload)
        elif payload["type"] == "done":
            done = payload
    return final


def test_replace_redraws_the_mask_and_keeps_the_rest():
    ensure_asset(CONTROLNET_SPEC)  # the bootstrapper's job in the running app
    jobs = JobManager(ModelManager(Settings.from_env()))
    scene, mask = _scene(), _mask()
    params = GenerationParams(
        mode="redraw",
        model=os.environ.get("MLXDRAW_GPU_MODEL", "sdxl-base-1.0"),
        prompt="a red apple on a table",
        negative="",
        seed=1234,
        schedule_kind="exponential",
        steps=8,
        timestep_offset=20,
        slope=1.0,
        lora_asset="dmd2",
        lora_strength=1.0,
        width=None,
        height=None,
        feather=None,
        start_sigma=None,
        preview_steps=(),
        variant="replace",
        mask_png=_png(mask),
    )
    out = np.asarray(Image.open(io.BytesIO(_final(jobs.submit(params, _png(scene))))).convert("RGB"))
    assert out.shape == scene.shape

    diff = np.abs(out.astype(np.int16) - scene.astype(np.int16)).max(axis=-1)
    keep, solid = mask == 0, mask == 255
    assert diff[keep].max() == 0  # untouched outside the mask, exactly
    assert diff[solid].mean() > 20  # drawn anew
    assert out[solid].mean() > 30  # not the black hole

    # the fade: a margin pixel is source × (1 − w) + new × w, so it moves away
    # from the source by at most w × 255 (+1 for rounding), and the inner
    # ring moves more than the outer one
    margin = (mask > 0) & (mask < 255)
    assert (diff[margin] <= mask[margin] / 255.0 * 255 + 1).all()
    inner, outer = mask == mask[margin].max(), mask == mask[margin].min()
    assert diff[inner].mean() > diff[outer].mean()
