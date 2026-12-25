"""Metal memory budget tests (CPU-only): phase toggles and env overrides."""

import mlx.core as mx
import numpy as np
import pytest

from mlxdraw_backend.pipeline import fp16_vae, metal_budget


@pytest.fixture(autouse=True)
def default_env(monkeypatch):
    """Default env per test."""
    monkeypatch.delenv("MLXDRAW_METAL_MEMORY_LIMIT_GB", raising=False)
    monkeypatch.delenv("MLXDRAW_METAL_CACHE_LIMIT_GB", raising=False)


GB = 1024 * 1024 * 1024


@pytest.fixture
def limits(monkeypatch) -> dict[str, list[int]]:
    """Recorder for the set_memory_limit/set_cache_limit calls."""
    calls: dict[str, list[int]] = {"mem": [], "cache": []}
    monkeypatch.setattr(
        metal_budget.mx, "set_memory_limit", lambda v: calls["mem"].append(v)
    )
    monkeypatch.setattr(
        metal_budget.mx, "set_cache_limit", lambda v: calls["cache"].append(v)
    )
    return calls


def test_decode_budget_sets_limits(limits):
    metal_budget.apply_decode_budget()
    assert limits == {"mem": [2 * GB], "cache": [4 * GB]}


def test_decode_budget_env_overrides(limits, monkeypatch):
    monkeypatch.setenv("MLXDRAW_METAL_MEMORY_LIMIT_GB", "6")
    monkeypatch.setenv("MLXDRAW_METAL_CACHE_LIMIT_GB", "8")

    metal_budget.apply_decode_budget()

    assert limits == {"mem": [6 * GB], "cache": [8 * GB]}


def test_sampling_budget_restores_defaults(limits):
    metal_budget.apply_decode_budget()
    assert limits == {"mem": [2 * GB], "cache": [4 * GB]}

    metal_budget.apply_sampling_budget()
    # MLX's default cache limit IS its default memory limit, so restoring
    # both from the captured default memory limit is the pristine state.
    assert limits["mem"] == [2 * GB, metal_budget._DEFAULT_MEMORY_LIMIT]
    assert limits["cache"] == [4 * GB, metal_budget._DEFAULT_MEMORY_LIMIT]


class _StubAE:
    """Autoencoder stand-in: encode/decode echo their input (finite)."""

    def encode(self, x):
        return x

    def decode(self, x):
        return x * 0.5


def test_encode_does_not_apply_budget(monkeypatch):
    """The encode path must not touch the decode budget: it runs before the
    sampling loop, where the decode limits would throttle every step."""
    calls: list[str] = []
    monkeypatch.setattr(fp16_vae, "apply_decode_budget", lambda: calls.append("d"))

    bundle = type("Bundle", (), {"autoencoder": _StubAE()})()
    fp16_vae.encode_checked(bundle, np.zeros((8, 8, 3), np.float32))
    assert calls == []


def test_decode_applies_budget(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(fp16_vae, "apply_decode_budget", lambda: calls.append("d"))

    bundle = type("Bundle", (), {"autoencoder": _StubAE()})()
    fp16_vae.decode_checked(bundle, mx.zeros((1, 4, 4, 4)))
    assert calls == ["d"]
