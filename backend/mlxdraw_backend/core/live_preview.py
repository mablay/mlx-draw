"""Live previews: what a generation would roughly show, while its prompt is
still being typed (@doc docs/backend/live-preview.md).

They share the checkpoint, the prompt cache and the safety detector with the
generation jobs, and always give way to one.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

import numpy as np

from ..imaging.pixels import pixels01_to_jpeg
from ..models.assets import TAESD_DECODER_SPEC, ensure_asset
from ..pipeline.bundle import text_conditioning
from ..pipeline.lcm import CancelledGeneration
from ..pipeline.live_preview import preview_dims, preview_latents
from ..pipeline.taesd import TaesdPreviewer
from ..safety import BLUR_THRESHOLD, blur_heavily
from .job_memory import JobMemory
from .jobs import GenerationParams, JobManager
from .memory_budget import WaitCancelled

Emit = Callable[[bytes], None]


class LivePreviews:
    """Renders one preview at a time beside the job manager."""

    def __init__(self, jobs: JobManager):
        self.jobs = jobs
        self._decoder: TaesdPreviewer | None = None

    def render(
        self, params: GenerationParams, outdated: Callable[[], bool], emit: Emit
    ) -> None:
        """Send a frame after each step, in the kinds of the job stream.

        The first step is always finished and shown, so that typing without a
        pause still shows something; the second only runs when `outdated` says
        that the text is still the same. A generation job ends the preview at
        the next step boundary.
        """
        jobs = self.jobs

        def job_runs() -> bool:
            return jobs.active_job_id is not None

        if job_runs():
            return
        # A missing checkpoint is refused before anything waits or loads.
        jobs.models.resolve_path(params.model)
        assert params.width is not None and params.height is not None  # validated
        width, height = preview_dims(params.width, params.height)
        memory = jobs.job_memory(replace(params, width=width, height=height), None)
        try:
            turn = jobs.keeper.gate.admit(
                memory.work, lambda: outdated() or job_runs()
            )
            with turn, jobs.group.session():
                if job_runs():
                    return
                self._render(params, memory, lambda: outdated() or job_runs(), emit)
        except (WaitCancelled, CancelledGeneration):
            return

    def _render(
        self,
        params: GenerationParams,
        memory: JobMemory,
        stop: Callable[[], bool],
        emit: Emit,
    ) -> None:
        jobs = self.jobs
        detector = jobs.require_detector() if params.sfw else None
        bundle = jobs.prepare_bundle(params, memory)

        def encode_prompt() -> Any:
            memory.before_prompt(bundle)
            memory.read(bundle.text_part)
            return text_conditioning(bundle, params.prompt)

        conditioning = jobs.prompts.get_or_encode(
            params.model, params.prompt, encode_prompt
        )
        memory.before_sampling(bundle)
        if self._decoder is None:
            self._decoder = TaesdPreviewer(ensure_asset(TAESD_DECODER_SPEC))
        assert params.width is not None and params.height is not None  # validated
        for latent in preview_latents(
            bundle, conditioning, params.seed, params.width, params.height
        ):
            image = np.asarray(self._decoder.decode(latent), dtype=np.float32)[0]
            hidden = detector is not None and detector.score(image) >= BLUR_THRESHOLD
            if hidden:
                image = blur_heavily(image)
            emit((b"\x02" if hidden else b"\x00") + pixels01_to_jpeg(image))
            if stop():
                return
