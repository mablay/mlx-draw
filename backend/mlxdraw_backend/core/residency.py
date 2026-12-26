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

from .system_memory import Pressure, available_bytes, pressure_level

logger = logging.getLogger("mlxdraw.memory")

GB = 1024**3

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
                for holding in self._marked:
                    holding.in_use = False
                    holding.last_used = time.monotonic()
                self._marked = None
                self.last_session = time.monotonic()

    def mark(self, holding: Holding) -> None:
        """Note a use; within a session the holding stays until it ends."""
        holding.last_used = time.monotonic()
        if self._marked is not None and not holding.in_use:
            holding.in_use = True
            self._marked.append(holding)


class Holding:
    """One model kept in memory (or not loaded at the moment).

    `weights_gb` is what a release frees, `work_gb` what running the model
    needs on top (@doc docs/backend/memory.md#resident-weights).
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
    ):
        self.name = name
        self.weights_gb = weights_gb
        self.work_gb = work_gb
        self.loaded = loaded
        self.idle_seconds = idle_seconds
        self.group = group or UseGroup()
        self.last_used = time.monotonic()
        self.in_use = False
        self._drop = drop
        self._keeper: MemoryKeeper | None = None

    @contextmanager
    def use(self) -> Iterator[None]:
        """A session of work with this model alone."""
        with self.group.session():
            self.group.mark(self)
            yield

    def before_load(self) -> None:
        """Make room for this model. Call right before loading it."""
        self.group.loaded.append(self.name)
        if self._keeper is not None:
            self._keeper.make_room(self)

    def attach(self, keeper: MemoryKeeper) -> None:
        self._keeper = keeper

    def try_release(self, reason: str) -> bool:
        """Drop the model unless it is in use; whether it was dropped."""
        if not self.group.lock.acquire(blocking=False):
            return False
        try:
            if self.in_use or not self.loaded():
                return False
            self._drop()
        finally:
            self.group.lock.release()
        # The model's modules refer to each other, so only a collection frees
        # them; MLX then keeps the buffers until its pool is cleared.
        gc.collect()
        mx.clear_cache()
        logger.info("released %s (%.1f GB): %s", self.name, self.weights_gb, reason)
        return True


class MemoryKeeper:
    """Watches memory pressure and idle time, and releases unused models."""

    def __init__(
        self,
        pressure: Callable[[], Pressure] = pressure_level,
        available: Callable[[], int | None] = available_bytes,
    ):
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
        with self._lock:
            return sorted(self._holdings, key=lambda holding: holding.last_used)

    def make_room(self, wanted: Holding) -> None:
        """Release unused models, least recently used first, until macOS can
        hand out what `wanted` needs. The load goes ahead either way."""
        available = self._available()
        if available is None:
            return
        missing = (wanted.weights_gb + wanted.work_gb) * GB - available
        if missing <= 0:
            return
        missing -= mx.get_cache_memory()
        mx.clear_cache()
        for holding in self._by_last_use():
            if missing <= 0:
                return
            if holding is not wanted and holding.try_release(f"room for {wanted.name}"):
                missing -= holding.weights_gb * GB
                wanted.group.released.append(holding.name)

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
