"""Work gate tests (CPU-only): what runs together, what waits, and in which order."""

import threading
import time
from collections.abc import Callable

import pytest

from mlxdraw_backend.core.memory_budget import (
    MemoryBudget,
    WaitCancelled,
    Work,
    WorkGate,
)
from mlxdraw_backend.core.residency import Holding, MemoryKeeper
from mlxdraw_backend.core.system_memory import Pressure


class Run:
    """Work on its own thread, running until told to finish."""

    def __init__(
        self,
        gate: WorkGate,
        gb: float,
        cancelled: Callable[[], bool] | None = None,
    ):
        self.work = Work(gb)
        self.started, self._finish = threading.Event(), threading.Event()
        self.cancelled = False
        self._gate, self._cancel = gate, cancelled
        self._thread = threading.Thread(target=self._main, daemon=True)
        queued = len(gate._waiting) + len(gate._running)
        self._thread.start()
        while len(gate._waiting) + len(gate._running) == queued:
            time.sleep(0.001)

    def _main(self) -> None:
        try:
            with self._gate.admit(self.work, self._cancel):
                self.started.set()
                self._finish.wait(5)
        except WaitCancelled:
            self.cancelled = True

    def runs(self) -> bool:
        return self.started.wait(5)

    def waits(self) -> bool:
        return not self.started.wait(0.05)

    def finish(self) -> None:
        self._finish.set()
        self._thread.join(5)


@pytest.fixture()
def gate() -> WorkGate:
    return WorkGate(MemoryBudget(10.5))  # 10 GB usable


def test_work_that_fits_runs_together_and_the_rest_waits(gate: WorkGate):
    job, small, large = Run(gate, 8), Run(gate, 2), Run(gate, 3)
    assert job.runs() and small.runs() and large.waits()
    small.finish()
    assert large.waits()  # 8 + 3 is still too much
    job.finish()
    assert large.runs()
    assert job.work.shared and large.work.waited_seconds > 0
    large.finish()


def test_work_over_the_budget_runs_alone(gate: WorkGate):
    small, huge = Run(gate, 1), Run(gate, 50)
    assert small.runs() and huge.waits()
    small.finish()
    assert huge.runs()
    later = Run(gate, 1)
    assert later.waits()
    huge.finish()
    assert later.runs()
    later.finish()


def test_later_work_does_not_overtake(gate: WorkGate):
    first, waiting, later = Run(gate, 8), Run(gate, 5), Run(gate, 1)
    assert first.runs() and waiting.waits() and later.waits()
    first.finish()
    assert waiting.runs() and later.runs()
    waiting.finish()
    later.finish()


def test_waiting_work_can_be_cancelled(gate: WorkGate):
    cancel = threading.Event()
    job, waiting = Run(gate, 8), Run(gate, 5, cancel.is_set)
    assert waiting.waits()
    cancel.set()
    waiting.finish()
    assert waiting.cancelled and not waiting.started.is_set()
    job.finish()
    after = Run(gate, 9)
    assert after.runs()
    after.finish()


def test_a_smaller_reservation_lets_waiting_work_start(gate: WorkGate):
    job, helper = Run(gate, 9), Run(gate, 2)
    assert helper.waits()
    gate.reserve(job.work, 8)
    assert helper.runs()
    job.finish()
    helper.finish()


def test_a_helper_releases_only_the_unused_models_it_needs_gone():
    keeper = MemoryKeeper(lambda: Pressure.NORMAL, lambda: None, MemoryBudget(10.7))
    loaded = {"checkpoint": True, "captions": True, "geometry": True}

    def model(name: str, weights: float, work: float) -> Holding:
        holding = Holding(
            name,
            weights_gb=weights,
            work_gb=work,
            loaded=lambda: loaded[name],
            drop=lambda: loaded.update({name: False}),
        )
        keeper.add(holding)
        return holding

    checkpoint = model("checkpoint", 6.8, 4.3)
    captions = model("captions", 1.6, 1.2)
    geometry = model("geometry", 4.7, 4.8)
    geometry.last_used, checkpoint.last_used = 1.0, 2.0
    with captions.use():
        assert loaded == {"checkpoint": True, "captions": True, "geometry": False}
    with geometry.use():
        assert loaded == {"checkpoint": False, "captions": False, "geometry": False}
