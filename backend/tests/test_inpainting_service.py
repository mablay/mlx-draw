"""Inpainting service tests with a fake network (no weights, runs anywhere MLX does)."""

from typing import Any

import mlx.core as mx
import numpy as np
import pytest

from mlxdraw_backend.inpainting import InpaintingService, InpaintingUnavailableError
from mlxdraw_backend.inpainting import service as service_module
from mlxdraw_backend.models.assets import AssetError


class FakeNetwork:
    """Records the input; predicts the mean of the visible pixels everywhere."""

    def __init__(self) -> None:
        self.inputs: list[np.ndarray] = []
        self.stages = 0

    def __call__(self, x: mx.array, on_stage: Any = None) -> mx.array:
        arr = np.array(x)
        self.inputs.append(arr)
        if on_stage is not None:
            on_stage(x)
            self.stages += 1
        visible = arr[0, ..., 3] == 0
        mean = arr[0, ..., :3][visible].mean(axis=0)
        return mx.array(np.broadcast_to(mean, arr.shape[:3] + (3,)).copy())


def _picture(height: int, width: int, seed: int = 3) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    rgb = rng.integers(0, 256, size=(height, width, 3), dtype=np.uint8)
    hole = np.zeros((height, width), dtype=bool)
    hole[height // 4 : height // 2, width // 3 : width // 2 + 1] = True
    return rgb, hole


def _service(network: FakeNetwork) -> InpaintingService:
    return InpaintingService(load_network=lambda: network)


@pytest.mark.parametrize("size", [(37, 53), (64, 64), (3, 5), (1, 9)])
def test_fill_keeps_the_size_and_every_pixel_outside_the_hole(size: tuple[int, int]):
    rgb, hole = _picture(*size)
    hole[0, 0] = True  # never empty, even for the one-pixel row
    network = FakeNetwork()
    out = _service(network).fill(rgb, hole)
    assert out.shape == rgb.shape and out.dtype == np.uint8
    assert np.array_equal(out[~hole], rgb[~hole])
    # the run is padded to a multiple of 8, at least 32 per side
    _, run_h, run_w, channels = network.inputs[0].shape
    assert channels == 4
    assert run_h % 8 == 0 and run_w % 8 == 0
    assert run_h >= max(32, size[0]) and run_w >= max(32, size[1])


def test_fill_hides_the_hole_from_the_network_and_fills_it():
    rgb, hole = _picture(40, 48)
    network = FakeNetwork()
    out = _service(network).fill(rgb, hole)
    x = network.inputs[0][0, :40, :48]
    assert np.all(x[hole, :3] == 0.0)
    assert np.all(x[hole, 3] == 1.0)
    assert np.all(x[~hole, 3] == 0.0)
    expected = np.round(rgb[~hole].astype(np.float32).mean(axis=0)).astype(np.uint8)
    assert np.all(np.abs(out[hole].astype(int) - expected.astype(int)) <= 1)
    assert network.stages == 1  # stages are evaluated as they come


def test_fill_is_deterministic():
    rgb, hole = _picture(40, 48)
    service = _service(FakeNetwork())
    assert np.array_equal(service.fill(rgb, hole), service.fill(rgb, hole))


def test_a_large_picture_runs_scaled_down_and_answers_at_full_size(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(service_module, "RUN_MAX_PIXELS", 32 * 32)
    rgb, hole = _picture(128, 96)
    network = FakeNetwork()
    out = _service(network).fill(rgb, hole)
    _, run_h, run_w, _ = network.inputs[0].shape
    assert run_h * run_w <= 40 * 32  # about the cap, padded up to the run size
    assert out.shape == rgb.shape
    assert np.array_equal(out[~hole], rgb[~hole])


def test_the_network_loads_once_on_first_use():
    loads: list[int] = []
    network = FakeNetwork()

    def load() -> FakeNetwork:
        loads.append(1)
        return network

    service = InpaintingService(load_network=load)
    assert not service.loaded
    rgb, hole = _picture(16, 16)
    service.fill(rgb, hole)
    service.fill(rgb, hole)
    assert service.loaded and loads == [1]


def test_missing_weights_are_unavailable_without_downloading(monkeypatch: pytest.MonkeyPatch):
    calls: list[bool] = []

    def offline(spec: Any, allow_network: bool = True) -> Any:
        calls.append(allow_network)
        raise AssetError("not cached")

    monkeypatch.setattr(service_module, "ensure_asset", offline)
    service = InpaintingService()
    rgb, hole = _picture(16, 16)
    with pytest.raises(InpaintingUnavailableError, match="not downloaded"):
        service.fill(rgb, hole)
    assert calls == [False]
    assert not service.loaded


def test_a_failing_run_is_unavailable():
    def broken(x: mx.array, on_stage: Any = None) -> mx.array:
        raise RuntimeError("boom")

    service = InpaintingService(load_network=lambda: broken)
    rgb, hole = _picture(16, 16)
    with pytest.raises(InpaintingUnavailableError, match="boom"):
        service.fill(rgb, hole)
