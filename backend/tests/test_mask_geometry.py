"""Mask-geometry tests (CPU-only): feather ramps, silhouette softening,
bilinear mask downscale.

These pin the invariants the masked render path relies on: linear edge
ramps with multiplicative corners, an unchanged full-coverage mask under
softening, and range/identity invariants of the half-pixel-center bilinear
resize the sampler's denoise mask runs through.
"""

import numpy as np
import pytest

from mlxdraw_backend.pipeline.inpaint import (
    RESTORE_RAMP,
    feathered_frame,
    resize_bilinear,
    restore_unchanged,
    soften_mask,
)


def test_feathered_frame_linear_ramps_and_corners():
    f = 10
    out = feathered_frame(40, 40, f)
    assert out[0, 0] == pytest.approx(0.1 * 0.1)  # corner: multiplicative ramps
    assert out[0, 20] == pytest.approx(0.1)  # top ramp, mid columns
    assert out[20, 0] == pytest.approx(0.1)  # left ramp, mid rows
    assert out[39, 20] == pytest.approx(0.1)  # bottom ramp
    assert out[5, 5] == pytest.approx(0.6 * 0.6)
    assert out[20, 20] == pytest.approx(1.0)  # interior untouched
    # monotone inward ramp on the left edge
    column = out[20, :f]
    assert np.all(np.diff(column) > 0)


def test_feathered_frame_zero_feather_covers_everything():
    out = feathered_frame(16, 24, 0)
    assert out.shape == (24, 16)
    assert np.all(out == 1.0)


def test_soften_mask_full_coverage_unchanged():
    mask = np.ones((48, 64), dtype=np.float32)
    out = soften_mask(mask, 8)
    assert np.allclose(out, 1.0)


def test_soften_mask_hard_edge_becomes_ramp():
    box = np.zeros((48, 64), dtype=np.float32)
    box[16:32, 24:40] = 1.0
    out = soften_mask(box, 8)
    assert out[24, 32] == pytest.approx(1.0)  # deep interior
    assert out[24, 2] == pytest.approx(0.0)  # far outside
    # across the left edge (columns 20..27, edge at 24): monotone inward
    row = out[24, 20:28]
    assert np.all(row > 0.0) and np.all(row < 1.0)
    assert np.all(np.diff(row) > 0)
    assert np.all((out >= 0.0) & (out <= 1.0))


def test_soften_mask_zero_radius_is_identity():
    rng = np.random.default_rng(3)
    mask = (rng.random((16, 16)) > 0.5).astype(np.float32)
    out = soften_mask(mask, 0)
    assert np.array_equal(out, mask)


def test_resize_bilinear_identity_and_range():
    rng = np.random.default_rng(7)
    mask = rng.random((32, 48)).astype(np.float32)
    same = resize_bilinear(mask, 32, 48)
    assert np.allclose(same, mask, atol=1e-6)
    up = resize_bilinear(mask, 64, 96)
    assert up.shape == (64, 96)
    assert float(up.min()) >= float(mask.min()) - 1e-6
    assert float(up.max()) <= float(mask.max()) + 1e-6


def test_resize_bilinear_matches_torch_bilinear():
    """Bitwise/nearest parity with the reference bilinear convention."""
    torch = pytest.importorskip("torch")
    rng = np.random.default_rng(11)
    for _ in range(10):
        h, w = rng.integers(3, 100, size=2)
        ho, wo = rng.integers(2, 130, size=2)
        a = rng.random((int(h), int(w))).astype(np.float32)
        ref = torch.nn.functional.interpolate(
            torch.from_numpy(a)[None, None], size=(int(ho), int(wo)), mode="bilinear"
        )[0, 0].numpy()
        assert np.abs(ref - resize_bilinear(a, int(ho), int(wo))).max() < 1e-5


def test_restore_unchanged_exact_where_kept_untouched_where_changed():
    rng = np.random.default_rng(0)
    source = rng.random((16, 16, 3), dtype=np.float32)
    image = rng.random((16, 16, 3), dtype=np.float32)
    mask = np.zeros((16, 16), dtype=np.float32)
    mask[:, 8:] = 0.5  # partial change: applied once by the sampler, kept
    mask[:, 12:] = 1.0
    mask[:, 4] = RESTORE_RAMP / 2  # inside the restore ramp: half way
    out = restore_unchanged(source, image, mask)
    assert np.array_equal(out[:, :4], source[:, :4])  # 0 -> source, bitwise
    assert np.allclose(out[:, 8:], image[:, 8:])  # partial or full -> decoded
    assert np.allclose(out[:, 4], (source[:, 4] + image[:, 4]) / 2)
