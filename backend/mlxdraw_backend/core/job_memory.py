"""The memory of one generation job: measure each phase, and free what the
job can do without when a phase would not fit
(@doc docs/backend/memory-relief.md#the-budget).
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from typing import Any

import mlx.core as mx

from ..pipeline.bundle import UNET_GB, VAE_FULL_GB, VAE_HALF_GB, Part
from .memory_budget import GB, Work
from .residency import Holding, MemoryKeeper, UseGroup

logger = logging.getLogger("mlxdraw.memory")

# Peaks above the resident weights at one megapixel, in GB
# (@doc docs/backend/memory.md#encode-and-decode-peaks).
PROMPT_PEAK = 0.2
ENCODE_PEAK = {"half": 1.9, "full": 3.8}
SAMPLING_PEAK = 1.4
CONTROLNET_SAMPLING_PEAK = 1.6
DECODE_PEAK = {"half": 3.3, "full": 6.6}
# Reading the UNet and merging a LoRA into it, above the UNet's own size.
MERGE_PEAK = 1.6

# Frees something the job has finished with; whether there was anything.
Release = Callable[[], bool]


class JobMemory:
    """One job's phases: what each peaked at, and what was done to fit it."""

    def __init__(
        self,
        keeper: MemoryKeeper,
        group: UseGroup,
        megapixels: float,
        controlnet: Holding | None = None,
        full_precision_vae: bool = False,
    ):
        self._keeper = keeper
        self._gate = keeper.gate
        self._group = group
        self._controlnet = controlnet
        # A smaller picture is not credited: the peaks have a fixed part.
        self._scale = max(1.0, megapixels)
        self._phase: str | None = None
        self.peaks: dict[str, float] = {}
        self.actions: list[str] = []
        self._sampling_peak = SAMPLING_PEAK if controlnet is None else CONTROLNET_SAMPLING_PEAK
        self._least_gb = self._least(full_precision_vae)
        self.work = Work(self._least_gb)

    def _least(self, full_precision_vae: bool) -> float:
        """What the job needs when everything but the UNet is freed in time.
        The UNet goes only when even the job alone would not fit."""
        precision = "full" if full_precision_vae else "half"
        weights = UNET_GB + (VAE_FULL_GB if full_precision_vae else VAE_HALF_GB)
        sampling = self._sampling_peak * self._scale
        if self._controlnet is not None:
            sampling += self._controlnet.weights_gb
        return weights + max(sampling, DECODE_PEAK[precision] * self._scale)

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
        limit = self._gate.budget.limit_gb
        peak = max(self.peaks.values(), default=0.0)
        return {
            "budget_gb": round(limit, 2),
            "peak_gb": round(peak, 2),
            "over_budget": peak > limit,
            "phases": {name: round(value, 2) for name, value in self.peaks.items()},
            "actions": list(self.actions),
            "loaded": list(self._group.loaded),
            "released": list(self._group.released),
            "waited_seconds": round(self.work.waited_seconds, 1),
        }

    # --- phases -----------------------------------------------------------

    def before_load(self, bundle: Any | None) -> None:
        """Before the checkpoint (None: not loaded) or its UNet is read."""
        self.start("load")
        missing = UNET_GB if bundle is None else bundle.unet_part.unread_gb
        self._fit(bundle, missing, MERGE_PEAK if missing else 0.0, scaled=False)

    def before_prompt(self, bundle: Any) -> None:
        self.start("prompt")
        self._fit(bundle, bundle.text_part.unread_gb, PROMPT_PEAK, scaled=False)

    def before_encode(self, bundle: Any) -> None:
        self.start("encode")
        self._fit(bundle, 0.0, ENCODE_PEAK[_precision(bundle)], self._text(bundle))

    def before_sampling(self, bundle: Any) -> None:
        """Also before the ControlNet is read."""
        self.start("sampling")
        net = self._controlnet
        missing = 0.0 if net is None or net.loaded() else net.weights_gb
        self._fit(bundle, missing, self._sampling_peak, self._text(bundle))

    def before_decode(self, bundle: Any) -> None:
        """Called again when the half-precision decode overflowed and the
        full-precision VAE takes over."""
        self.start("decode")
        finished = [*self._text(bundle), self._release_controlnet]
        finished.append(lambda: self._release_part(bundle.unet_part, bundle.drop_unet))
        self._fit(bundle, 0.0, DECODE_PEAK[_precision(bundle)], finished)

    def read(self, part: Part[Any]) -> None:
        """Have a part of the checkpoint in memory, reading it if released."""
        if not part.loaded:
            self._group.loaded.append(part.name)
        part.read()

    # --- fitting ----------------------------------------------------------

    def _text(self, bundle: Any) -> list[Release]:
        return [lambda: self._release_part(bundle.text_part, bundle.text_part.drop)]

    def _release_part(self, part: Part[Any], drop: Callable[[], bool]) -> bool:
        if not drop():
            return False
        self._group.released.append(part.name)
        return True

    def _release_controlnet(self) -> bool:
        net = self._controlnet
        if net is None:
            return False
        self._group.finish(net)
        if not net.try_release("the job has finished with it"):
            return False
        self._group.released.append(net.name)
        return True

    def _note(self, action: str) -> None:
        if action not in self.actions:
            self.actions.append(action)

    def _own_weights(self, bundle: Any | None) -> float:
        net = self._controlnet
        held = net.weights_gb if net is not None and net.loaded() else 0.0
        return held + (bundle.held_gb if bundle is not None else 0.0)

    def _fit(
        self,
        bundle: Any | None,
        missing_gb: float,
        peak_gb: float,
        finished: Sequence[Release] = (),
        scaled: bool = True,
    ) -> None:
        """Free memory, cheapest first, until the phase fits: the weights it
        still has to read, and its peak on top."""
        need = missing_gb + peak_gb * (self._scale if scaled else 1.0)
        with self._gate.lock:

            def over(extra_gb: float = 0.0) -> bool:
                active = mx.get_active_memory() / GB
                beside = self._gate.pending_beside(self.work)
                usable = self._gate.budget.usable_gb
                return active + need + beside + extra_gb > usable

            pool = mx.get_cache_memory() / GB
            if pool > 0 and over(pool):
                mx.clear_cache()
                self._note("cleared the buffer pool")
            if over() and bundle is not None and drop_vae_copy(bundle):
                mx.clear_cache()
                self._note("dropped the full-precision VAE copy")
            self._keeper.release_unused(over, "room for a job", self._group.released)
            for release in finished:
                if not over():
                    break
                release()
            self._gate.reserve(
                self.work, max(self._least_gb, self._own_weights(bundle) + need)
            )
        if missing_gb and bundle is not None:
            self._keeper.make_room("a job", need, self._group.released)


def _precision(bundle: Any) -> str:
    return "half" if bundle.vae_fp16_ok else "full"


def drop_vae_copy(bundle: Any) -> bool:
    """Free the full-precision VAE kept for the overflow fallback; whether it
    was freed. Only when it can be read from the checkpoint again, and not
    when it is the VAE in use."""
    if (
        bundle.load_vae_fp32 is None
        or bundle.vae_fp32_params is None
        or not bundle.vae_fp16_ok
    ):
        return False
    bundle.vae_fp32_params = None
    return True


def log_report(job_id: str, report: dict[str, Any]) -> None:
    level = logging.WARNING if report["over_budget"] else logging.INFO
    phases = ", ".join(f"{name} {gb:.1f}" for name, gb in report["phases"].items())
    notes = [*report["actions"], *(f"loaded {name}" for name in report["loaded"])]
    notes += [f"released {name}" for name in report["released"]]
    if report["waited_seconds"]:
        notes.append(f"waited {report['waited_seconds']} s for other work")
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
