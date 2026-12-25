"""SFW screening policy: thresholds, step streak rule, preview blur.

Pure policy over a detector score (@doc docs/backend/sfw-screening.md): the
detector itself lives in `detector.py`, the render loop only calls the hooks.
"""

from __future__ import annotations

from typing import Literal

import numpy as np
from PIL import Image, ImageFilter

# A preview scoring at or above this is blurred before it is encoded.
BLUR_THRESHOLD = 0.5
# This many consecutive screened steps at or above the stop threshold end the
# generation.
STOP_THRESHOLD = 0.79
STOP_STREAK = 2
# The redraw source and the final image are blocked at or above this.
BLOCK_THRESHOLD = 0.5

NSFW_MESSAGE = (
    "Potentially NSFW content detected. Try varying the prompt / seed."
)

BlockStage = Literal["source", "step", "final"]


class NsfwBlockedError(Exception):
    """Screening ended the job: nothing is delivered."""

    def __init__(self, stage: BlockStage, score: float) -> None:
        self.stage = stage
        self.score = score
        super().__init__(NSFW_MESSAGE)


def blur_heavily(image: np.ndarray) -> np.ndarray:
    """Blur a [0, 1] preview until nothing recognisable remains."""
    arr = np.asarray(image, dtype=np.float32)
    arr = arr.reshape(arr.shape[-3:])
    pil = Image.fromarray((np.clip(arr, 0.0, 1.0) * 255 + 0.5).astype(np.uint8))
    radius = max(pil.size) / 12
    blurred = pil.filter(ImageFilter.GaussianBlur(radius))
    return np.asarray(blurred, dtype=np.float32) / 255.0


class StepScreener:
    """Per-job rule over the screened steps' scores, in step order."""

    def __init__(self) -> None:
        self._streak = 0

    def observe(self, score: float) -> bool:
        """Record one screened step; True when the job must stop."""
        self._streak = self._streak + 1 if score >= STOP_THRESHOLD else 0
        return self._streak >= STOP_STREAK
