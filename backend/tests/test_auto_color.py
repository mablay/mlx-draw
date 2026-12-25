import numpy as np

from mlxdraw_backend.imaging.auto_color import (
    LADDER,
    auto_color,
    choose_correction,
    gaussian_blur,
)


def _scene(n=192, seed=0):
    rng = np.random.default_rng(seed)
    base = gaussian_blur(rng.random((n, n, 3), dtype=np.float32), 10) * 0.5 + 0.25
    return base.astype(np.float32)


def test_blur_preserves_constant_and_mirrors():
    img = np.full((70, 90, 3), 0.4, dtype=np.float32)
    assert np.allclose(gaussian_blur(img, 12), 0.4, atol=1e-5)


def test_identical_images_zero_correction():
    s = _scene()
    corr, radius = choose_correction(s, s)
    assert radius == LADDER[0]
    assert np.abs(corr).max() == 0
    assert np.array_equal(auto_color(s, s), s)


def test_uniform_shift_removed_at_smallest_radius():
    s = _scene()
    r = s - 0.1
    _, radius = choose_correction(s, r)
    assert radius == LADDER[0]
    out = auto_color(s, r)
    assert np.abs(out - s).max() < 1e-4


def test_moved_edge_pushes_radius_up():
    s = np.full((192, 192, 3), 0.2, dtype=np.float32)
    s[:, 96:] = 0.9
    r = np.full_like(s, 0.2)
    r[:, 104:] = 0.9
    _, radius = choose_correction(s, r)
    assert radius > LADDER[0]


def test_mask_gating_and_determinism():
    s = _scene()
    r = np.clip(s - 0.1, 0, 1)
    mask = np.zeros(s.shape[:2], dtype=np.float32)
    mask[50:150, 50:150] = 1.0
    out = auto_color(s, r, mask)
    assert np.array_equal(out[mask == 0], r[mask == 0])
    assert np.abs(out[80:120, 80:120] - s[80:120, 80:120]).max() < 1e-3
    assert np.array_equal(out, auto_color(s, r, mask))


def test_non_square_float32_result_shape():
    rng = np.random.default_rng(1)
    s = rng.random((128, 192, 3), dtype=np.float32)
    r = rng.random((128, 192, 3), dtype=np.float32)
    out = auto_color(s, r, np.ones((128, 192), dtype=np.float32))
    assert out.shape == (128, 192, 3) and out.dtype == np.float32
