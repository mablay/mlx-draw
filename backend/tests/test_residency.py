"""Memory keeper tests (CPU-only): what is released, when, and what never is."""

import threading
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from mlxdraw_backend.core import residency
from mlxdraw_backend.core.memory_budget import GB, MemoryBudget
from mlxdraw_backend.core.residency import Holding, MemoryKeeper, UseGroup
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.core.system_memory import Pressure, available_bytes, pressure_level
from mlxdraw_backend.models import manager as manager_module
from mlxdraw_backend.models.manager import ModelManager


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now


class Mac:
    """The system as the keeper sees it."""

    def __init__(self) -> None:
        self.pressure = Pressure.NORMAL
        self.available: int | None = 100 * GB
        self.keeper = MemoryKeeper(lambda: self.pressure, lambda: self.available, MemoryBudget(100.5))


@pytest.fixture()
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    clock = Clock()
    monkeypatch.setattr(residency, "time", clock)
    return clock


@pytest.fixture()
def mac(clock: Clock) -> Mac:
    return Mac()


class Model:
    def __init__(self, mac: Mac, name: str, gb: float = 1.0, group: UseGroup | None = None):
        self.loaded = True
        self.holding = Holding(
            name,
            weights_gb=gb,
            work_gb=0.0,
            loaded=lambda: self.loaded,
            drop=self._drop,
            group=group,
        )
        mac.keeper.add(self.holding)

    def _drop(self) -> None:
        self.loaded = False


def on_other_thread(work: Callable[[], None]) -> None:
    thread = threading.Thread(target=work)
    thread.start()
    thread.join()


@pytest.mark.parametrize(
    ("pressure", "kept_after", "released_after"),
    [
        (Pressure.NORMAL, 599, 600),
        (Pressure.WARNING, 59, 60),
        (Pressure.CRITICAL, None, 0),
    ],
)
def test_an_unused_model_is_released_sooner_under_pressure(
    mac: Mac, clock: Clock, pressure: Pressure, kept_after: int | None, released_after: int
):
    model = Model(mac, "a")
    mac.pressure = pressure
    start = clock.now
    if kept_after is not None:
        clock.now = start + kept_after
        mac.keeper.check()
        assert model.loaded
    clock.now = start + released_after
    mac.keeper.check()
    assert not model.loaded


def test_a_model_in_use_is_never_released(mac: Mac, clock: Clock):
    model = Model(mac, "a")
    mac.pressure = Pressure.CRITICAL
    with model.holding.use():
        clock.now += 10_000
        on_other_thread(mac.keeper.check)
        assert model.loaded
    mac.keeper.check()
    assert not model.loaded


def test_idle_time_counts_from_the_end_of_the_use(mac: Mac, clock: Clock):
    model = Model(mac, "a")
    with model.holding.use():
        clock.now += 10_000
    clock.now += 599
    mac.keeper.check()
    assert model.loaded


def test_room_is_made_least_recently_used_first_and_only_as_needed(mac: Mac, clock: Clock):
    old, recent = Model(mac, "old", gb=4), Model(mac, "recent", gb=4)
    clock.now += 1
    old.holding.last_used, recent.holding.last_used = 1.0, 2.0
    wanted = Model(mac, "wanted", gb=6)
    wanted.loaded = False
    mac.available = 3 * GB
    with wanted.holding.use():
        wanted.holding.before_load()
    assert not old.loaded
    assert recent.loaded


def test_nothing_is_released_when_the_model_fits_or_memory_is_unknown(mac: Mac):
    other, wanted = Model(mac, "other"), Model(mac, "wanted", gb=6)
    for available in (7 * GB, None):
        mac.available = available
        wanted.holding.before_load()
        assert other.loaded


def test_a_job_keeps_the_models_it_already_uses_when_it_loads_another(mac: Mac):
    group = UseGroup()
    used, unused = Model(mac, "used", group=group), Model(mac, "unused", group=group)
    wanted = Model(mac, "wanted", gb=50, group=group)
    mac.available = 0
    with group.session():
        group.mark(used.holding)
        wanted.holding.before_load()
        assert used.loaded
        assert not unused.loaded


def test_the_watch_survives_a_failed_look(monkeypatch: pytest.MonkeyPatch):
    looks = threading.Semaphore(0)

    def failing() -> Pressure:
        looks.release()
        raise RuntimeError("no answer")

    monkeypatch.setattr(residency, "POLL_SECONDS", 0.001)
    keeper = MemoryKeeper(failing, lambda: None)
    keeper.start()
    try:
        assert all(looks.acquire(timeout=5) for _ in range(3))
    finally:
        keeper.stop()


def test_the_active_checkpoint_stays_longer_than_the_second(
    mac: Mac, clock: Clock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(manager_module, "load_sdxl_from_file", lambda _path: cast(Any, SimpleNamespace(held_gb=6.8)))
    settings = Settings(
        models_root=tmp_path, catalog_cache_path=tmp_path / "c.json", catalog_live=False
    )
    models = ModelManager(settings, keeper=mac.keeper)
    monkeypatch.setattr(models, "resolve_path", lambda _id: (tmp_path / "x", None))
    monkeypatch.setattr(models, "_check_architecture", lambda _id, _path: None)
    models.get_bundle("first")
    models.get_bundle("second")
    clock.now += 600
    mac.keeper.check()
    assert models.loaded_models == ["second"]
    clock.now += 1200
    mac.keeper.check()
    assert models.loaded_models == []
    models.get_bundle("first")  # a released checkpoint loads again
    assert models.loaded_models == ["first"]


def test_macos_answers():
    assert pressure_level() in Pressure
    available = available_bytes()
    assert available is not None
    assert 0 < available < 2**40
