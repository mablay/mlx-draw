"""Replace mask reading and request (CPU-only): hole, paste weight, condition."""

import io
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest
from PIL import Image

from mlxdraw_backend.core.jobs import GenerationParams, JobError, _replace_request
from mlxdraw_backend.pipeline.replace import (
    EmptySelectionError,
    hole_and_alpha,
    repaint_condition,
)


def _square(size: int = 200, side: int = 50, at: int = 75) -> np.ndarray:
    m = np.zeros((size, size), np.float32)
    m[at : at + side, at : at + side] = 1.0
    return m


def test_a_hard_mask_is_its_own_hole_and_paste_weight():
    hole, alpha = hole_and_alpha(_square())
    assert np.array_equal(hole, _square())
    assert np.array_equal(alpha, _square())


def test_a_soft_margin_is_redrawn_solid_and_pasted_by_its_value():
    m = _square()
    m[70:75, 75:125] = np.linspace(0.2, 0.8, 5)[:, None]  # the frontend's fade above the square
    hole, alpha = hole_and_alpha(m)
    assert (hole[70:125, 75:125] == 1).all()  # solid over the whole touched area
    assert hole[69, 100] == 0 and hole[100, 125] == 0
    assert np.array_equal(alpha, m)  # the paste weight is the mask itself


def test_empty_selection_raises():
    with pytest.raises(EmptySelectionError):
        hole_and_alpha(np.zeros((64, 64), np.float32))


def test_repaint_condition_blacks_out_the_hole():
    pixels = np.full((64, 64, 3), 0.7, np.float32)
    hole = np.zeros((64, 64), np.float32)
    hole[10:20, 10:20] = 1
    cond = repaint_condition(pixels, hole)
    assert cond.shape == (1, 64, 64, 3)
    assert cond[0, 15, 15].max() == 0 and np.allclose(cond[0, 40, 40], 0.7)


def _png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_empty_selection_is_a_typed_job_error():
    params = GenerationParams(
        mode="redraw", model="m", prompt="p", negative="", seed=1, schedule_kind="exponential",
        steps=8, timestep_offset=20, slope=1.0, lora_asset=None, lora_strength=None, width=None,
        height=None, feather=None, start_sigma=None, preview_steps=(), variant="replace",
        mask_png=_png_bytes(Image.new("L", (64, 64), 0)),
    )
    manager = SimpleNamespace(require_controlnet=lambda: object())
    with pytest.raises(JobError) as err:
        _replace_request(params, _png_bytes(Image.new("RGB", (64, 64))), cast(Any, manager))
    assert err.value.code == "invalid_params"


def test_missing_controlnet_asset_is_a_typed_job_error(monkeypatch: pytest.MonkeyPatch):
    from mlxdraw_backend.core.jobs import JobManager, _load_cached_controlnet
    from mlxdraw_backend.models import assets

    monkeypatch.setattr(assets, "resolve_local", lambda spec: None)
    manager = JobManager(models=None)
    assert manager.controlnet_loader is _load_cached_controlnet
    with pytest.raises(JobError) as err:
        manager.require_controlnet()
    assert err.value.code == "asset_not_ready"
    assert "controlnet" in err.value.message


def test_controlnet_is_a_pinned_support_asset():
    from mlxdraw_backend.models.assets import CONTROLNET_SPEC, SUPPORT_ASSET_KEYS
    from mlxdraw_backend.models.bootstrapper import LABELS

    assert "controlnet" in SUPPORT_ASSET_KEYS and "controlnet" in LABELS
    assert CONTROLNET_SPEC.sha256 is not None and len(CONTROLNET_SPEC.sha256) == 64


def _ring(size: int = 256, outer: int = 80, inner: int = 64) -> np.ndarray:
    """A band: the edge of a disc, the shape Blend sends as its selection."""
    yy, xx = np.mgrid[:size, :size]
    r = np.hypot(yy - size / 2, xx - size / 2)
    return ((r < outer) & (r >= inner)).astype(np.float32)


def test_band_selection_redraws_only_the_band():
    band = _ring()
    params = GenerationParams(
        mode="redraw", model="m", prompt="p", negative="", seed=1, schedule_kind="exponential",
        steps=8, timestep_offset=20, slope=1.0, lora_asset=None, lora_strength=None, width=None,
        height=None, feather=None, start_sigma=None, preview_steps=(), variant="replace",
        mask_png=_png_bytes(Image.fromarray((band * 255).astype(np.uint8))),
    )
    manager = SimpleNamespace(require_controlnet=lambda: object())
    request = _replace_request(params, _png_bytes(Image.new("RGB", (256, 256))), cast(Any, manager))
    assert np.array_equal(request.mask, band)  # the hole is the band, the core is not in it
    assert request.paste_alpha is not None
    assert np.array_equal(request.paste_alpha, band)  # core and outside keep the source
    assert request.paste_alpha[128, 128] == 0
