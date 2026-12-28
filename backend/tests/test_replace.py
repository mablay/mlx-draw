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
    strip_band_steps,
    strip_paste_weight,
    strip_start_steps,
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


@pytest.mark.parametrize(
    ("steps", "bands"),
    [
        (1, [1, 1, 1, 1, 1]),  # past the only step: never redrawn
        (2, [1, 1, 1, 1, 1]),
        (4, [1, 1, 2, 2, 3]),
        (8, [2, 3, 4, 5, 6]),
        (12, [3, 5, 6, 8, 9]),
        (20, [5, 8, 11, 14, 16]),
    ],
)
def test_strip_bands_start_at_the_reference_noise_level(steps: int, bands: list[int]):
    assert strip_band_steps(steps) == bands


def _straight_edge(width: int = 64) -> tuple[np.ndarray, np.ndarray]:
    """A hole over the left 40 px and the frontend's strip to its right, as 8-bit values."""
    hole = np.zeros((16, 160), np.float32)
    hole[:, :40] = 1
    distance = np.arange(160, dtype=np.float32) - 39
    ramp = np.where(distance > 0, np.clip((width + 0.5 - distance) / width, 0, 1), 0)
    return hole, np.tile(np.round(ramp * 255) / 255, (16, 1)).astype(np.float32)


def test_strip_blocks_start_later_the_farther_they_are_from_the_hole():
    start = strip_start_steps(*_straight_edge(), 8)
    assert start.shape == (2, 20)
    assert start[0].tolist() == [0] * 5 + [2, 2, 3, 3, 4, 5, 5, 6] + [8] * 7
    narrow = strip_start_steps(*_straight_edge(32), 8)
    assert narrow[0].tolist() == [0] * 5 + [2, 3, 4, 5] + [8] * 11


def test_strip_is_pasted_fully_nearby_and_fades_over_its_farther_half():
    hole, strip = _straight_edge()
    weight = strip_paste_weight(hole, strip)[0]
    assert (weight[:71] == 1).all()  # the hole and the nearer half
    assert (np.diff(weight[71:104]) < 0).all()
    assert weight[87] == pytest.approx(0.52, abs=0.01)
    assert (weight[104:] == 0).all()  # past the strip the source comes back exactly


def test_the_change_masks_fade_does_not_show_beside_the_strip():
    hole, strip = _straight_edge()
    faded = hole.copy()
    faded[:, 36:40] = [1.0, 0.75, 0.5, 0.25]
    strip = np.where(hole > 0, 1.0, strip)  # as the frontend sends it
    assert (strip_paste_weight(faded, strip)[0, :71] == 1).all()


def test_the_change_mask_keeps_its_weight_where_no_strip_starts():
    hole, strip = _straight_edge()
    soft = hole * 0.3
    assert np.allclose(strip_paste_weight(soft, strip)[0, :40], 0.3)


def _strip_params(strip: np.ndarray | None) -> GenerationParams:
    mask = np.zeros((64, 160), np.uint8)
    mask[:, :40] = 255
    return GenerationParams(
        mode="redraw", model="m", prompt="p", negative="", seed=1, schedule_kind="exponential",
        steps=4, timestep_offset=20, slope=1.0, lora_asset=None, lora_strength=None, width=None,
        height=None, feather=None, start_sigma=None, preview_steps=(), variant="replace",
        mask_png=_png_bytes(Image.fromarray(mask)),
        strip_png=None if strip is None else _png_bytes(Image.fromarray(strip)),
    )


def test_the_strip_reaches_the_render_request_and_leaves_the_condition_alone():
    manager = cast(Any, SimpleNamespace(require_controlnet=lambda: object()))
    extract = _png_bytes(Image.new("RGB", (160, 64), (90, 90, 90)))
    strip = np.zeros((64, 160), np.uint8)
    strip[:, 40:104] = 255 - np.arange(64, dtype=np.uint8) * 4
    plain = _replace_request(_strip_params(None), extract, manager)
    joined = _replace_request(_strip_params(strip), extract, manager)
    assert plain.start_steps is None
    assert joined.start_steps is not None
    assert joined.start_steps[0, :5].tolist() == [0] * 5
    assert joined.start_steps[0, 5] == 1 and joined.start_steps[0, 12] == 3
    assert (joined.start_steps[0, 13:] == 4).all()
    assert np.array_equal(joined.mask, plain.mask)  # the hole is the change mask alone
    assert plain.control is not None and joined.control is not None
    assert np.array_equal(
        np.asarray(joined.control.conditions[0]), np.asarray(plain.control.conditions[0])
    )
