"""The memory budget of a generation job: measure each phase, and take the
actions that cost no model reload when a phase would not fit
(@doc docs/backend/memory-relief.md#the-budget).
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import mlx.core as mx

from .residency import GB, UseGroup

logger = logging.getLogger("mlxdraw.memory")

MARGIN_GB = 0.5

# Peaks above the resident weights at one megapixel, in GB
# (@doc docs/backend/memory.md#encode-and-decode-peaks).
ENCODE_PEAK = {"half": 1.9, "full": 3.8}
SAMPLING_PEAK = 1.4
DECODE_PEAK = {"half": 3.3, "full": 6.6}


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


class JobMemory:
    """One job's phases: what each peaked at, and what was done to fit it."""

    def __init__(self, budget: MemoryBudget, group: UseGroup, megapixels: float):
        self._budget = budget
        self._group = group
        # A smaller picture is not credited: the peaks have a fixed part.
        self._scale = max(1.0, megapixels)
        self._phase: str | None = None
        self.peaks: dict[str, float] = {}
        self.actions: list[str] = []

    # --- measuring --------------------------------------------------------

    def start(self, phase: str) -> None:
        """Close the running phase and measure this one from here."""
        self._close()
        mx.reset_peak_memory()
        self._phase = phase

    def _close(self) -> None:
        if self._phase is not None:
            peak = mx.get_peak_memory() / GB
            self.peaks[self._phase] = max(self.peaks.get(self._phase, 0.0), peak)
            self._phase = None

    def report(self) -> dict[str, Any]:
        """The figures for the log and the done event, in GB. Peaks are the
        whole process: every resident model and anything running beside."""
        self._close()
        peak = max(self.peaks.values(), default=0.0)
        return {
            "budget_gb": round(self._budget.limit_gb, 2),
            "peak_gb": round(peak, 2),
            "over_budget": peak > self._budget.limit_gb,
            "phases": {name: round(value, 2) for name, value in self.peaks.items()},
            "actions": list(self.actions),
            "loaded": list(self._group.loaded),
            "released": list(self._group.released),
        }

    # --- fitting ----------------------------------------------------------

    def _over(self, peak_gb: float) -> bool:
        return mx.get_active_memory() / GB + peak_gb * self._scale > self._budget.usable_gb

    def _clear_pool(self, peak_gb: float) -> None:
        pool = mx.get_cache_memory() / GB
        if pool > 0 and self._over(peak_gb + pool / self._scale):
            mx.clear_cache()
            self._note("cleared the buffer pool")

    def _drop_vae_copy(self, bundle: Any) -> None:
        if drop_vae_copy(bundle):
            self._note("dropped the full-precision VAE copy")

    def _note(self, action: str) -> None:
        if action not in self.actions:
            self.actions.append(action)

    def before_encode(self, bundle: Any) -> None:
        self.start("encode")
        self._fit(bundle, ENCODE_PEAK[_precision(bundle)])

    def before_sampling(self, bundle: Any) -> None:
        self.start("sampling")
        self._fit(bundle, SAMPLING_PEAK)

    def _fit(self, bundle: Any, peak_gb: float) -> None:
        self._clear_pool(peak_gb)
        if self._over(peak_gb):
            self._drop_vae_copy(bundle)

    def before_decode(self, bundle: Any) -> None:
        """Called again when the half-precision decode overflowed and the
        full-precision VAE takes over."""
        self.start("decode")
        self._fit(bundle, DECODE_PEAK[_precision(bundle)])


def _precision(bundle: Any) -> str:
    return "half" if getattr(bundle, "vae_fp16_ok", True) else "full"


def drop_vae_copy(bundle: Any) -> bool:
    """Free the full-precision VAE kept for the overflow fallback; whether it
    was freed. Only when it can be read from the checkpoint again, and not
    when it is the VAE in use."""
    reload: Callable[[], dict] | None = getattr(bundle, "load_vae_fp32", None)
    if reload is None or bundle.vae_fp32_params is None or not bundle.vae_fp16_ok:
        return False
    bundle.vae_fp32_params = None
    return True


def log_report(job_id: str, report: dict[str, Any]) -> None:
    level = logging.WARNING if report["over_budget"] else logging.INFO
    phases = ", ".join(f"{name} {gb:.1f}" for name, gb in report["phases"].items())
    notes = [*report["actions"], *(f"loaded {name}" for name in report["loaded"])]
    notes += [f"released {name}" for name in report["released"]]
    logger.log(
        level,
        "job %s peaked at %.1f of %.1f GB%s (%s)%s",
        job_id[:8],
        report["peak_gb"],
        report["budget_gb"],
        ", over the budget" if report["over_budget"] else "",
        phases,
        "; " + "; ".join(notes) if notes else "",
    )
