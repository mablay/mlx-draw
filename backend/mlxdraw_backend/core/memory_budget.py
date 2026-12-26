"""How much memory the backend may use, and which work may run at once.

Each generation job or helper run is a `Work` that reserves what it needs.
Work that does not fit beside what is running waits for its turn
(@doc docs/backend/memory-relief.md#work-at-the-same-time).
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass

import mlx.core as mx

GB = 1024**3
MARGIN_GB = 0.5
# How often waiting work looks whether it was cancelled.
CANCEL_POLL_SECONDS = 0.1


@dataclass(frozen=True)
class MemoryBudget:
    """What the backend may use: the machine's recommended GPU working set,
    or a smaller figure to act like a smaller machine."""

    limit_gb: float

    @classmethod
    def of_machine(cls) -> MemoryBudget:
        return cls(int(mx.device_info()["max_recommended_working_set_size"]) / GB)

    @property
    def usable_gb(self) -> float:
        return self.limit_gb - MARGIN_GB


class WaitCancelled(Exception):
    """The work was cancelled before its turn came."""


class Work:
    """One job or helper run: the most it will still need, weights included,
    and how much of that its loaded models already take."""

    def __init__(self, reserved_gb: float, held_gb: Callable[[], float] = lambda: 0.0):
        self.reserved_gb = reserved_gb
        self.held_gb = held_gb
        self.waited_seconds = 0.0
        # Whether other work ran at any time beside it.
        self.shared = False


class WorkGate:
    """Admits work in the order it arrives, as long as it fits together."""

    def __init__(self, budget: MemoryBudget):
        self.budget = budget
        # Also held while memory is freed for running work, so that nothing
        # is admitted on figures that are about to change.
        self.lock = threading.Condition(threading.RLock())
        self._running: list[Work] = []
        self._waiting: list[Work] = []

    def reserved_gb(self) -> float:
        return sum(work.reserved_gb for work in self._running)

    def pending_beside(self, work: Work) -> float:
        """What the other running work may still allocate."""
        return sum(
            max(0.0, other.reserved_gb - other.held_gb())
            for other in self._running
            if other is not work
        )

    def reserve(self, work: Work, gb: float) -> None:
        with self.lock:
            work.reserved_gb = gb
            self.lock.notify_all()

    def _may_start(self, work: Work) -> bool:
        if self._waiting[0] is not work:
            return False
        # Alone it always runs: there is nothing left to wait for.
        return (
            not self._running
            or self.reserved_gb() + work.reserved_gb <= self.budget.usable_gb
        )

    @contextmanager
    def admit(
        self, work: Work, cancelled: Callable[[], bool] | None = None
    ) -> Iterator[None]:
        """Wait until the work fits, then run it. The caller must hold no
        model while waiting."""
        start = time.monotonic()
        with self.lock:
            self._waiting.append(work)
            try:
                while not self._may_start(work):
                    if cancelled is not None and cancelled():
                        raise WaitCancelled
                    self.lock.wait(None if cancelled is None else CANCEL_POLL_SECONDS)
                self._running.append(work)
            finally:
                self._waiting.remove(work)
                self.lock.notify_all()
            if len(self._running) > 1:
                for running in self._running:
                    running.shared = True
        work.waited_seconds = time.monotonic() - start
        try:
            yield
        finally:
            with self.lock:
                self._running.remove(work)
                self.lock.notify_all()
