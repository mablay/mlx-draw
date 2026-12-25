"""ViTMatte-S on MLX: resampling operators, window layout, shapes, torch parity.

The operator and shape tests need no weights. The parity test (GPU, local,
`MLXDRAW_GPU_TESTS=1`) loads the cached sha-pinned checkpoint and compares
with the reference implementation on the CPU when `torch` and `transformers`
are importable.
"""

import importlib.util
import os

import mlx.core as mx
import numpy as np
import pytest

from mlxdraw_backend.models.assets import MATTING_SPEC, resolve_local
from mlxdraw_backend.segmentation import matting
from mlxdraw_backend.segmentation.matting import ViTMatte


@pytest.mark.parametrize(
    "resample", [matting._linear_resample, matting._cubic_resample]
)
def test_resample_operators_preserve_constants_and_identity(resample):
    for src, dst in [(14, 14), (14, 40), (63, 127)]:
        op = resample(src, dst)
        assert op.shape == (dst, src)
        np.testing.assert_allclose(op.sum(axis=1), 1.0, atol=1e-5)
    np.testing.assert_allclose(resample(14, 14), np.eye(14), atol=1e-6)


def test_window_partition_round_trips_with_padding():
    x = mx.array(np.random.default_rng(0).random((1, 20, 30, 3), dtype=np.float32))
    windows, padded = matting._window_partition(x)
    assert windows.shape == (6, matting.WINDOW, matting.WINDOW, 3)
    np.testing.assert_array_equal(
        np.array(matting._window_unpartition(windows, padded, (20, 30))), np.array(x)
    )


def test_matte_pads_to_the_size_divisor_and_returns_the_input_size():
    model = ViTMatte()
    image = np.zeros((70, 45, 3), dtype=np.uint8)
    alpha = model.matte(image, np.full((70, 45), 0.5, dtype=np.float32))
    assert alpha.shape == (70, 45)
    assert alpha.dtype == np.float32
    assert 0.0 <= alpha.min() and alpha.max() <= 1.0


@pytest.mark.gpu
@pytest.mark.skipif(
    os.environ.get("MLXDRAW_GPU_TESTS") != "1",
    reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1",
)
@pytest.mark.skipif(
    importlib.util.find_spec("torch") is None
    or importlib.util.find_spec("transformers") is None,
    reason="the torch reference is not installed",
)
def test_alpha_matches_the_torch_cpu_reference():
    import torch
    from transformers import VitMatteForImageMatting

    path = resolve_local(MATTING_SPEC)
    if path is None:
        pytest.skip("the matting asset is not cached")
    model = ViTMatte.from_file(path)
    reference = VitMatteForImageMatting.from_pretrained(MATTING_SPEC.repo_id).eval()

    rng = np.random.default_rng(0)
    for height, width in [(200, 300), (333, 641)]:
        image = rng.integers(0, 256, (height, width, 3), dtype=np.uint8)
        trimap = np.zeros((height, width), dtype=np.float32)
        trimap[height // 4 : 3 * height // 4, width // 4 : 3 * width // 4] = 0.5
        trimap[height // 3 : 2 * height // 3, width // 3 : 2 * width // 3] = 1.0
        got = model.matte(image, trimap)

        pixels = np.concatenate(
            [(image / 255.0 - 0.5) / 0.5, trimap[..., None]], axis=-1
        ).astype(np.float32)
        pixels = np.pad(pixels, ((0, -height % 32), (0, -width % 32), (0, 0)))
        with torch.no_grad():
            want = reference(
                pixel_values=torch.from_numpy(pixels).permute(2, 0, 1)[None]
            ).alphas[0, 0, :height, :width]
        assert np.abs(got - want.numpy()).max() < 1e-3
