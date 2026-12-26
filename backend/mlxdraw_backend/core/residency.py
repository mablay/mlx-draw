"""Which models stay in memory, and when they are released.

Every model the backend holds is a `Holding`. Its owner marks when the model
is in use; the `MemoryKeeper` releases holdings that are not, because macOS
runs short of memory, because another model needs the room, or because the
model was not used for a long time (@doc docs/backend/memory-relief.md).
"""

from __future__ import annotations

import gc
import logging
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager

import mlx.core as mx

from .memory_budget import GB, MemoryBudget, Work, WorkGate
from .system_memory import Pressure, available_bytes, pressure_level

logger = logging.getLogger("mlxdraw.memory")

# Unused for this long, a model is released even when memory is plentiful.
HELPER_IDLE_SECONDS = 10 * 60.0
ACTIVE_IDLE_SECONDS = 30 * 60.0
# The same under a memory pressure warning; critical pressure does not wait.
WARNING_IDLE_SECONDS = 60.0
# MLX's pool of freed buffers is returned once nothing has run for this long.
POOL_IDLE_SECONDS = 30.0
POLL_SECONDS = 2.0


class UseGroup:
    """Models used together by one piece of work at a time.

    A session is one such piece of work (a generation job, a caption). It
    holds the group's lock, so nothing in the group is released from another
    thread while it runs. Inside it, a model that the session has not marked
    may still be released to make room for one it needs.
    """

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.last_session = time.monotonic()
        self._marked: list[Holding] | None = None
        # What the running (or last) session loaded, and released for it.
        self.loaded: list[str] = []
        self.released: list[str] = []

    @contextmanager
    def session(self) -> Iterator[None]:
        with self.lock:
            self._marked = []
            self.loaded = []
            self.released = []
            try:
                yield
            finally:
                self.last_session = time.monotonic()
                for holding in self._marked:
                    holding.in_use = False
                    holding.last_used = self.last_session
                self._marked = None

    def finish(self, holding: Holding) -> None:
        """The session needs this model no longer; it may be released."""
        if self._marked is not None and holding in self._marked:
            self._marked.remove(holding)
            holding.in_use = False
            holding.last_used = time.monotonic()

    def mark(self, holding: Holding) -> None:
        """Note a use; within a session the holding stays until it ends."""
        holding.last_used = time.monotonic()
        if self._marked is not None and not holding.in_use:
            holding.in_use = True
            self._marked.append(holding)


class Holding:
    """One model kept in memory (or not loaded at the moment).

    `weights_gb` is the model's size, `work_gb` what running it needs on top
    (@doc docs/backend/memory.md#resident-weights). `held_gb` is what a
    release frees now, for a model that can be partly loaded.
    """

    def __init__(
        self,
        name: str,
        *,
        weights_gb: float,
        work_gb: float,
        loaded: Callable[[], bool],
        drop: Callable[[], None],
        group: UseGroup | None = None,
        idle_seconds: float = HELPER_IDLE_SECONDS,
        held_gb: Callable[[], float] | None = None,
    ):
        self.name = name
        self.weights_gb = weights_gb
        self.work_gb = work_gb
        self.loaded = loaded
        self._held_gb = held_gb
        self.idle_seconds = idle_seconds
        self.group = group or UseGroup()
        self.last_used = time.monotonic()
        self.in_use = False
        self._drop = drop
        self._keeper: MemoryKeeper | None = None

    @property
    def held_gb(self) -> float:
        """What the model takes at the moment."""
        if not self.loaded():
            return 0.0
        return self.weights_gb if self._held_gb is None else self._held_gb()

    @contextmanager
    def use(self) -> Iterator[None]:
        """A session of work with this model alone, once there is room for it."""
        if self._keeper is None:
            with self.group.session():
                self.group.mark(self)
                yield
            return
        gate = self._keeper.gate
        work = Work(self.weights_gb + self.work_gb, lambda: self.held_gb)
        with gate.admit(work), self.group.session():
            self.group.mark(self)
            self._keeper.fit_helper(self)
            if not work.shared:
                mx.reset_peak_memory()
            yield
            if not work.shared:  # else the peak counter is not this run's alone
                logger.info(
                    "%s peaked at %.1f of %.1f GB%s",
                    self.name,
                    mx.get_peak_memory() / GB,
                    gate.budget.limit_gb,
                    f", waited {work.waited_seconds:.1f} s"
                    if work.waited_seconds >= 0.1
                    else "",
                )

    def before_load(self) -> None:
        """Make room for this model. Call right before loading it."""
        self.group.loaded.append(self.name)
        if self._keeper is not None:
            self._keeper.make_room(
                self.name, self.weights_gb + self.work_gb, self.group.released, self
            )

    def attach(self, keeper: MemoryKeeper) -> None:
        self._keeper = keeper

    def try_release(self, reason: str) -> bool:
        """Drop the model unless it is in use; whether it was dropped."""
        if not self.group.lock.acquire(blocking=False):
            return False
        try:
            if self.in_use or not self.loaded():
                return False
            freed = self.held_gb
            self._drop()
        finally:
            self.group.lock.release()
        # The model's modules refer to each other, so only a collection frees
        # them; MLX then keeps the buffers until its pool is cleared.
        gc.collect()
        mx.clear_cache()
        logger.info("released %s (%.1f GB): %s", self.name, freed, reason)
        return True


class MemoryKeeper:
    """Watches memory pressure and idle time, and releases unused models."""

    def __init__(
        self,
        pressure: Callable[[], Pressure] = pressure_level,
        available: Callable[[], int | None] = available_bytes,
        budget: MemoryBudget | None = None,
    ):
        self.gate = WorkGate(budget or MemoryBudget.of_machine())
        self._pressure = pressure
        self._available = available
        self._lock = threading.Lock()
        self._holdings: list[Holding] = []
        self._last_pressure = Pressure.NORMAL
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def add(self, holding: Holding) -> None:
        holding.attach(self)
        with self._lock:
            self._holdings.append(holding)

    def remove(self, holding: Holding) -> None:
        with self._lock:
            if holding in self._holdings:
                self._holdings.remove(holding)

    def _by_last_use(self) -> list[Holding]:
        """Least recently used first; of models used together, small ones first."""
        with self._lock:
            return sorted(
                self._holdings, key=lambda holding: (holding.last_used, holding.weights_gb)
            )

    def release_unused(
        self, over: Callable[[], bool], reason: str, released: list[str]
    ) -> None:
        """Release models that are not in use until `over` says it is enough."""
        for holding in self._by_last_use():
            if not over():
                return
            if holding.try_release(reason):
                released.append(holding.name)

    def fit_helper(self, helper: Holding) -> None:
        """Bring the helper, the work beside it and the unused models within
        the budget, by releasing unused models."""
        gate = self.gate

        def over() -> bool:
            unused = sum(h.held_gb for h in self._by_last_use() if not h.in_use)
            return gate.reserved_gb() + unused > gate.budget.usable_gb

        with gate.lock:
            self.release_unused(over, f"room for {helper.name}", helper.group.released)
            in_use = (mx.get_active_memory() + mx.get_cache_memory()) / GB
            if in_use + helper.weights_gb + helper.work_gb > gate.budget.usable_gb:
                mx.clear_cache()

    def make_room(
        self, name: str, need_gb: float, released: list[str], wanted: Holding | None = None
    ) -> None:
        """Release unused models, least recently used first, until macOS can
        hand out what is needed. The load goes ahead either way."""
        available = self._available()
        if available is None:
            return
        missing = need_gb * GB - available
        if missing <= 0:
            return
        missing -= mx.get_cache_memory()
        mx.clear_cache()
        for holding in self._by_last_use():
            if missing <= 0:
                return
            held = holding.held_gb
            if holding is not wanted and holding.try_release(f"room for {name}"):
                missing -= held * GB
                released.append(holding.name)

    def check(self) -> None:
        """One look at pressure and idle times."""
        pressure = self._pressure()
        if pressure != self._last_pressure:
            logger.info("memory pressure is %s", pressure.name.lower())
            self._last_pressure = pressure
        now = time.monotonic()
        holdings = self._by_last_use()
        for holding in holdings:
            limit = holding.idle_seconds
            reason = "unused for a long time"
            if pressure is not Pressure.NORMAL:
                limit = WARNING_IDLE_SECONDS if pressure is Pressure.WARNING else 0.0
                reason = f"memory pressure is {pressure.name.lower()}"
            if now - holding.last_used >= limit:
                holding.try_release(reason)
        self._clear_idle_pool(holdings, now)

    @staticmethod
    def _clear_idle_pool(holdings: list[Holding], now: float) -> None:
        busy = any(holding.in_use for holding in holdings)
        last = max((h.group.last_session for h in holdings), default=now)
        if not busy and now - last >= POOL_IDLE_SECONDS and mx.get_cache_memory() > 0:
            mx.clear_cache()

    def start(self) -> None:
        if self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="memory", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join()
            self._thread = None

    def _run(self) -> None:
        while not self._stop.wait(POLL_SECONDS):
            try:
                self.check()
            except Exception:  # the watch must outlive one failed look
                logger.exception("memory check failed")
