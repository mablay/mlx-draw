"""Object-removal fill service over Big-LaMa: lazy load, serialized.

The weights resolve through the shared HF cache like every other support
asset (sha-pinned single file, @doc docs/backend/model-management.md). The
startup bootstrapper downloads them; until it has, a fill is refused as
unavailable instead of downloading inside a request. The first fill loads
the weights (about 200 MB), and they then stay in memory until the
memory keeper releases them (core/residency.py). Calls serialize behind one lock.

A fill takes an RGB picture and a hole and answers the same picture with
the hole filled: pixels outside the hole come back exactly as sent, so the
caller only has to blend the answer through its own fade
(@doc docs/backend/inpainting.md#the-fill). The network runs at full
resolution up to about one megapixel; a larger picture is scaled down for
the run and the fill scaled back up. The sides are padded to a multiple of 8
(and at least 32) by reflection for the run and cropped back afterwards.
"""

from __future__ import annotations

import logging
import math
from collections.abc import Callable

import mlx.core as mx
import numpy as np
from PIL import Image

from ..core.residency import Holding
from ..models.assets import LAMA_SPEC, AssetError, ensure_asset

logger = logging.getLogger("mlxdraw.inpainting")

# The network runs at full resolution up to this many pixels: about
# 0.5 s and under 2 GB at one megapixel.
RUN_MAX_PIXELS = 1024 * 1024
# The network downsamples three times by 2.
SIDE_MULTIPLE = 8
# Smallest side a run uses: the network pads by reflection at every scale,
# which needs a few pixels even at one eighth of the input.
MIN_RUN_SIDE = 32

# A forward pass: (1, H, W, 4) input -> (1, H, W, 3) RGB in [0, 1].
# `on_stage` receives intermediate outputs to evaluate.
Network = Callable[..., mx.array]


class InpaintingUnavailableError(RuntimeError):
    """The fill model is missing or failed to load or run."""


class InpaintingService:
    """The object-removal fill entry point over the resident Big-LaMa."""

    def __init__(self, load_network: Callable[[], Network] | None = None):
        self._load_network = load_network or _load_lama
        self._network: Network | None = None
        self.holding = Holding(
            "the object-removal model",
            weights_gb=0.19,
            work_gb=1.2,
            loaded=lambda: self.loaded,
            drop=self._drop,
        )

    def _drop(self) -> None:
        self._network = None

    @property
    def loaded(self) -> bool:
        return self._network is not None

    def fill(self, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
        """`rgb` (H, W, 3) uint8 with the `hole` (H, W) bool filled.

        Pixels outside the hole are returned unchanged. The hole must not be
        empty; the caller validates that.
        """
        height, width = hole.shape
        with self.holding.use():
            network = self._ensure_loaded()
            scale = min(1.0, math.sqrt(RUN_MAX_PIXELS / (width * height)))
            run_w = max(1, round(width * scale))
            run_h = max(1, round(height * scale))
            if scale < 1.0:
                run_rgb = np.asarray(
                    Image.fromarray(rgb).resize((run_w, run_h), Image.Resampling.LANCZOS),
                    dtype=np.float32,
                ) / 255.0
                # Any hole pixel that touches a run pixel keeps it in the hole.
                run_hole = (
                    np.asarray(
                        Image.fromarray(hole.astype(np.uint8) * 255).resize(
                            (run_w, run_h), Image.Resampling.BILINEAR
                        )
                    )
                    > 0
                )
            else:
                run_rgb = rgb.astype(np.float32) / 255.0
                run_hole = hole
            try:
                predicted = _run(network, run_rgb, run_hole)
            except Exception as exc:
                raise InpaintingUnavailableError(f"LaMa run failed: {exc}") from exc
            finally:
                mx.clear_cache()
        if scale < 1.0:
            predicted = np.stack(
                [
                    np.asarray(
                        Image.fromarray(predicted[..., c]).resize(
                            (width, height), Image.Resampling.BICUBIC
                        )
                    )
                    for c in range(3)
                ],
                axis=-1,
            )
        filled = np.round(np.clip(predicted, 0.0, 1.0) * 255.0).astype(np.uint8)
        out = rgb.copy()
        out[hole] = filled[hole]
        return out

    def _ensure_loaded(self) -> Network:
        if self._network is None:
            self.holding.before_load()
            self._network = self._load_network()
        return self._network


def _run(network: Network, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """One padded forward pass; (H, W, 3) float RGB prediction at the input size."""
    height, width = hole.shape
    m = _pad(hole.astype(np.float32))[..., None]
    x = np.concatenate([_pad(rgb) * (1.0 - m), m], axis=-1)[None]
    y = network(mx.array(x), on_stage=mx.eval)
    mx.eval(y)
    return np.array(y)[0, :height, :width]


def _padded_side(n: int) -> int:
    return max(MIN_RUN_SIDE, n + (-n) % SIDE_MULTIPLE)


def _pad(a: np.ndarray) -> np.ndarray:
    """Pad H and W at the bottom and right up to the run size by reflection.

    numpy reflects repeatedly when the pad exceeds the side; a one-pixel side
    cannot reflect and repeats its edge instead.
    """
    ph = _padded_side(a.shape[0]) - a.shape[0]
    pw = _padded_side(a.shape[1]) - a.shape[1]
    if not (ph or pw):
        return a
    mode = "reflect" if min(a.shape[0], a.shape[1]) > 1 else "edge"
    return np.pad(a, ((0, ph), (0, pw)) + ((0, 0),) * (a.ndim - 2), mode=mode)


def _load_lama() -> Network:
    """The pinned Big-LaMa weights from the cache (never downloads)."""
    from .lama import LaMa, load_weights

    try:
        path = ensure_asset(LAMA_SPEC, allow_network=False)
    except AssetError as exc:
        raise InpaintingUnavailableError(
            "the LaMa object-removal model is not downloaded yet"
        ) from exc
    try:
        network = LaMa(load_weights(path))
    except Exception as exc:
        raise InpaintingUnavailableError(f"LaMa load failed: {exc}") from exc
    logger.info("LaMa object-removal model loaded")
    return network
