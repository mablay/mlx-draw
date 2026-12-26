"""Job memory budget tests (CPU-only): which action is taken when, the report,
and the full-precision VAE copy that is dropped and read again."""

from typing import Any

import mlx.core as mx
import numpy as np
import pytest

from mlxdraw_backend.__main__ import parse_settings
from mlxdraw_backend.core import job_memory
from mlxdraw_backend.core.job_memory import JobMemory
from mlxdraw_backend.core.memory_budget import GB, MemoryBudget, Work
from mlxdraw_backend.core.prompt_cache import PromptCache
from mlxdraw_backend.core.residency import Holding, MemoryKeeper, UseGroup
from mlxdraw_backend.core.system_memory import Pressure
from mlxdraw_backend.pipeline import fp16_vae, metal_budget

from .stubs import stub_bundle, stub_part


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


class World:
    """A checkpoint, a ControlNet and a caption model under one budget. What
    is loaded makes up the active memory."""

    def __init__(
        self, monkeypatch: pytest.MonkeyPatch, limit: float = 10.7, replace: bool = False
    ):
        self.heap = Heap(0.0)
        monkeypatch.setattr(job_memory, "mx", self.heap)
        self.keeper = MemoryKeeper(lambda: Pressure.NORMAL, lambda: None, MemoryBudget(limit))
        self.group = UseGroup()
        self.models = {"the ControlNet": replace, "captions": False}
        self.controlnet = self._holding("the ControlNet", 2.34, self.group)
        self.captions = self._holding("captions", 1.6, None)
        self.bundle = stub_bundle()
        self.bundle.unet_part.read()
        self.bundle.text_part.read()
        self.replace = replace

    def _holding(self, name: str, gb: float, group: UseGroup | None) -> Holding:
        holding = Holding(
            name,
            weights_gb=gb,
            work_gb=1.2,
            loaded=lambda: self.models[name],
            drop=lambda: self.models.update({name: False}),
            group=group,
        )
        self.keeper.add(holding)
        return holding

    def job(self, megapixels: float = 1.0) -> JobMemory:
        net = self.controlnet if self.replace else None
        return JobMemory(self.keeper, self.group, megapixels, net)

    def run(self, phase: str, memory: JobMemory | None = None) -> JobMemory:
        """One phase of a job, over live figures."""
        memory = memory or self.job()
        world = self

        class Live(Heap):
            def get_active_memory(self) -> int:
                gb = world.bundle.held_gb + world.controlnet.held_gb + world.captions.held_gb
                return int(gb * GB)

        self.heap.get_active_memory = Live(0.0).get_active_memory  # type: ignore[method-assign]
        with self.group.session():
            if self.replace:
                self.group.mark(self.controlnet)
            getattr(memory, f"before_{phase}")(self.bundle)
        return memory

    @property
    def freed(self) -> list[str]:
        gone = [] if self.bundle.vae_fp32_params is not None else ["copy"]
        gone += [] if self.bundle.text_part.loaded else ["text"]
        return gone + ([] if self.bundle.unet_part.loaded else ["unet"])


def test_nothing_is_done_on_a_large_machine(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch, limit=37.4, replace=True)
    world.models["captions"] = True
    world.heap.pool = 9.6
    memory = world.job()
    for phase in ("load", "prompt", "encode", "sampling", "decode"):
        world.run(phase, memory)
    assert memory.report()["actions"] == []
    assert world.freed == [] and all(world.models.values()) and world.heap.pool == 9.6


def test_what_costs_least_goes_first(monkeypatch: pytest.MonkeyPatch):
    # 6.77 + 3.3 fits into 10.2 once the pool is empty.
    world = World(monkeypatch)
    world.heap.pool = 2.0
    world.run("decode")
    assert world.heap.pool == 0 and world.freed == []
    # A model nobody uses goes before a part of the job's own checkpoint.
    world.models["captions"] = True
    memory = world.run("decode")
    assert world.freed == ["copy"] and not world.models["captions"]
    assert memory.report()["actions"] == ["dropped the full-precision VAE copy"]


def test_a_job_frees_only_what_it_has_finished_with(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch, replace=True)
    memory = world.run("sampling")
    assert world.freed == ["copy", "text"]
    assert memory.report()["released"] == ["the text encoders"]
    assert world.models["the ControlNet"]  # sampling needs it
    world.run("decode", memory)
    assert not world.models["the ControlNet"]
    assert world.bundle.unet_part.loaded  # what is left fits
    assert memory.report()["released"] == ["the ControlNet"]


def test_the_unet_goes_for_a_full_precision_decode(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch)
    world.bundle.vae_fp16_ok = False
    world.run("decode")
    assert world.freed == ["text", "unet"]


def test_a_larger_picture_needs_more(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch)
    world.run("decode", world.job(megapixels=1.5))
    assert world.freed == ["copy", "text"]


def test_a_vae_copy_without_a_source_is_kept(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch)
    world.bundle.load_vae_fp32 = None
    world.run("decode", world.job(megapixels=1.5))
    assert "copy" not in world.freed


def test_a_running_helper_counts_with_all_it_may_need(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch)
    memory = world.job()
    gate = world.keeper.gate
    with gate.admit(memory.work), gate.admit(Work(1.9)):
        world.run("decode", memory)
    assert world.freed == ["copy", "text"]
    # The job then holds on to no more than the budget leaves beside it.
    assert memory.work.reserved_gb == pytest.approx(4.78 + 0.16 + 3.3, abs=0.01)


def test_the_report_has_every_phase_and_the_overrun(monkeypatch: pytest.MonkeyPatch):
    world = World(monkeypatch)
    heap, memory = world.heap, world.job()
    memory.start("load")
    heap.peak = 7.0
    memory.before_sampling(stub_bundle())
    heap.peak = 8.0
    memory.before_decode(stub_bundle())
    heap.peak = 11.0
    memory.before_decode(stub_bundle(vae_fp16_ok=False))  # the retry in full precision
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
    bundle = stub_bundle(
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


def test_a_part_reads_its_weights_again():
    reads: list[str] = []
    part = stub_part("text", 1.5, reads)
    assert part.unread_gb == 1.5  # opened, not read
    part.read()
    assert part.unread_gb == 0 and reads == []
    assert part.drop() and not part.loaded and not part.drop()
    part.read()
    assert reads == ["text"] and part.unread_gb == 0


def test_a_dropped_unet_has_no_lora():
    bundle = stub_bundle(vae_cast=False, vae_fp32_params=None, merged_lora=("dmd2", 1.0))
    bundle.unet_part.read()
    assert bundle.held_gb == pytest.approx(4.78 + 0.31)
    bundle.drop_unet()
    assert bundle.merged_lora is None
    assert bundle.held_gb == pytest.approx(0.31)


def test_a_prompt_is_encoded_once_per_checkpoint():
    cache, calls = PromptCache(capacity=2), []

    def encode() -> tuple[mx.array, mx.array]:
        calls.append(1)
        return mx.zeros(1), mx.zeros(1)

    for model, prompt in (("a", "x"), ("a", "x"), ("b", "x"), ("a", "x")):
        cache.get_or_encode(model, prompt, encode)
    assert len(calls) == 2
    cache.get_or_encode("a", "y", encode)  # pushes out the least recently used
    cache.get_or_encode("a", "x", encode)
    assert len(calls) == 3
    cache.get_or_encode("b", "x", encode)
    assert len(calls) == 4
