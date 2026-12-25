"""NSFW detector service: preprocessing and `score(image)`.

The detector is a ViT-tiny classifier run by an MLX port
(@doc docs/backend/sfw-screening.md). Its weights are a support asset the
startup bootstrapper fetches; loading never downloads, so a job under SFW
mode fails closed when the asset is absent.
"""

from __future__ import annotations

from typing import Protocol

import mlx.core as mx
import numpy as np
from PIL import Image

from ..models.assets import NSFW_DETECTOR_SPEC, AssetError, ensure_asset
from .vit import SIZE, NsfwDetector, load_detector_network


class NsfwScorer(Protocol):
    """Anything that scores an image: P(NSFW) in [0, 1]."""

    def score(self, image: np.ndarray | mx.array) -> float: ...


class DetectorUnavailableError(RuntimeError):
    """The detector asset is missing or cannot be loaded."""


def preprocess(image: np.ndarray | mx.array) -> np.ndarray:
    """(H, W, 3) or (1, H, W, 3) [0, 1] pixels -> (384, 384, 3) float32.

    A bicubic squash to the model's square input, the resize its published
    transform uses.
    """
    arr = np.asarray(image, dtype=np.float32)
    arr = arr.reshape(arr.shape[-3:])
    pil = Image.fromarray((np.clip(arr, 0.0, 1.0) * 255 + 0.5).astype(np.uint8))
    resized = pil.convert("RGB").resize((SIZE, SIZE), Image.Resampling.BICUBIC)
    return np.asarray(resized, dtype=np.float32) / 255.0


class MlxNsfwScorer:
    """The real detector: MLX ViT-tiny in fp16."""

    def __init__(self, network: NsfwDetector) -> None:
        self._network = network

    def score(self, image: np.ndarray | mx.array) -> float:
        batch = mx.array(preprocess(image)[None]).astype(mx.float16)
        logits = self._network(batch).astype(mx.float32)
        return float(mx.softmax(logits, axis=-1)[0, 0])  # label order: NSFW, SFW


def load_detector() -> NsfwScorer:
    """Load the detector from the cached asset (offline); typed on failure."""
    try:
        path = ensure_asset(NSFW_DETECTOR_SPEC, allow_network=False)
    except AssetError as exc:
        raise DetectorUnavailableError(str(exc)) from None
    return MlxNsfwScorer(load_detector_network(str(path)))
