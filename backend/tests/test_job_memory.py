"""Job memory budget tests (CPU-only): which action is taken when, the report,
and the full-precision VAE copy that is dropped and read again."""

from types import SimpleNamespace
from typing import Any

import mlx.core as mx
import numpy as np
import pytest

from mlxdraw_backend.__main__ import parse_settings
from mlxdraw_backend.core import job_memory
from mlxdraw_backend.core.job_memory import JobMemory, MemoryBudget
from mlxdraw_backend.core.residency import GB, UseGroup
from mlxdraw_backend.pipeline import fp16_vae, metal_budget


class Heap:
    """MLX's memory figures, in GB."""

    def __init__(self, active: float, pool: float = 0.0):
        self.active, self.pool, self.peak = active, pool, active

    def get_active_memory(self) -> int:
        return int(self.active * GB)

    def get_cache_memory(self) -> int:
        return int(self.pool * GB)

    def get_peak_memory(self) -> int:
        return int(self.peak * GB)

    def reset_peak_memory(self) -> None:
        self.peak = self.active

    def clear_cache(self) -> None:
        self.pool = 0.0


def _bundle(**over: Any) -> SimpleNamespace:
    fields: dict[str, Any] = {"vae_fp16_ok": True, "vae_fp32_params": {}, "load_vae_fp32": dict}
    return SimpleNamespace(**{**fields, **over})


def _memory(
    monkeypatch: pytest.MonkeyPatch, heap: Heap, limit: float = 10.7, megapixels: float = 1.0
) -> JobMemory:
    monkeypatch.setattr(job_memory, "mx", heap)
    return JobMemory(MemoryBudget(limit), UseGroup(), megapixels)


def test_nothing_is_done_on_a_large_machine(monkeypatch: pytest.MonkeyPatch):
    heap, bundle = Heap(9.1, pool=9.6), _bundle()
    memory = _memory(monkeypatch, heap, limit=37.4)
    memory.before_encode(bundle)
    memory.before_sampling(bundle)
    memory.before_decode(bundle)
    assert memory.report()["actions"] == []
    assert heap.pool == 9.6 and bundle.vae_fp32_params is not None


def test_the_cheapest_action_that_fits_comes_first(monkeypatch: pytest.MonkeyPatch):
    # 6.77 + 3.3 fits into 10.2 once the pool is empty; the copy stays.
    heap, bundle = Heap(6.77, pool=2.0), _bundle()
    memory = _memory(monkeypatch, heap)
    memory.before_decode(bundle)
    assert heap.pool == 0
    assert memory.report()["actions"] == ["cleared the buffer pool"]
    assert bundle.vae_fp32_params is not None
    # With the ControlNet that is not enough.
    memory = _memory(monkeypatch, Heap(9.1))
    memory.before_decode(bundle)
    assert memory.report()["actions"] == ["dropped the full-precision VAE copy"]
    assert bundle.vae_fp32_params is None


def test_a_larger_picture_needs_more(monkeypatch: pytest.MonkeyPatch):
    for megapixels, kept in ((1.0, True), (2.0, False)):
        bundle = _bundle()
        _memory(monkeypatch, Heap(5.0), megapixels=megapixels).before_decode(bundle)
        assert (bundle.vae_fp32_params is not None) == kept


def test_the_vae_in_use_or_without_a_source_is_kept(monkeypatch: pytest.MonkeyPatch):
    for bundle in (_bundle(vae_fp16_ok=False), _bundle(load_vae_fp32=None)):
        _memory(monkeypatch, Heap(9.9)).before_decode(bundle)
        assert bundle.vae_fp32_params is not None


def test_the_report_has_every_phase_and_the_overrun(monkeypatch: pytest.MonkeyPatch):
    heap = Heap(6.0)
    memory = _memory(monkeypatch, heap)
    memory.start("load")
    heap.peak = 7.0
    memory.before_sampling(_bundle())
    heap.peak = 8.0
    memory.before_decode(_bundle())
    heap.peak = 11.0
    memory.before_decode(_bundle(vae_fp16_ok=False))  # the retry in full precision
    heap.peak = 9.0
    report = memory.report()
    assert report["phases"] == {"load": 7.0, "sampling": 8.0, "decode": 11.0}
    assert (report["peak_gb"], report["budget_gb"], report["over_budget"]) == (11.0, 10.7, True)


class _OverflowingVae:
    """Overflows in half precision, works in full precision."""

    def __init__(self) -> None:
        self.weights = "half"

    def update(self, params: Any) -> None:
        self.weights = params["weights"]

    def parameters(self) -> dict[str, Any]:
        return {}

    def decode(self, x: mx.array) -> mx.array:
        return x if self.weights == "full" else x * mx.array(float("nan"))

    encode = decode


@pytest.mark.parametrize("direction", ["encode", "decode"])
def test_a_dropped_copy_is_read_again_when_half_precision_overflows(
    direction: str, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(metal_budget.mx, "set_memory_limit", lambda _v: None)
    monkeypatch.setattr(metal_budget.mx, "set_cache_limit", lambda _v: None)
    reads: list[int] = []
    bundle = _bundle(
        autoencoder=_OverflowingVae(),
        load_vae_fp32=lambda: reads.append(1) or {"weights": "full"},
    )
    assert job_memory.drop_vae_copy(bundle)
    asked: list[bool] = []
    if direction == "decode":
        out = fp16_vae.decode_checked(
            bundle, mx.zeros((1, 4, 4, 4)), lambda: asked.append(bundle.vae_fp16_ok)
        )
        assert asked == [True, False]  # the budget is checked again for the retry
    else:
        out = fp16_vae.encode_checked(bundle, np.zeros((8, 8, 3), np.float32))
    assert bool(mx.isfinite(out).all())
    assert reads == [1]
    assert not job_memory.drop_vae_copy(bundle)  # it is the VAE in use now


def test_the_memory_budget_flag():
    assert parse_settings([])[0].memory_budget_gb is None
    assert parse_settings(["--memory-budget", "10.7"])[0].memory_budget_gb == 10.7
    with pytest.raises(SystemExit):
        parse_settings(["--memory-budget", "0"])
