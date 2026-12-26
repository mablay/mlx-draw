"""MoGe-3 geometry service: lazy load, serialized calls, small result cache.

The weights resolve through the shared HF cache like every other support
asset (sha-pinned, @doc docs/backend/model-management.md) and import through
the `mlx-vlm` runtime on first use. Predict calls serialize behind one lock
(single-flight): concurrent requests wait, they never interleave on the one
model. Results are kept in a small LRU keyed by the sha256 of the uploaded
image and the inference parameters, so re-entering the tool on an unchanged
sprite costs nothing.

The model reads only the RGB channels of the upload, so pixels hidden under
the sprite's alpha still give it context. Alpha is used afterwards, to
classify the mesh (@doc docs/backend/geometry.md#cell-classification).

The prediction is reduced to a coarse grid of about `GRID_LONG_SIDE`
vertices on the longest side, sampled at pixel centres; the client keeps the
texture at native resolution. Points leave in Y-up camera space with the
camera looking down -Z (the OpenGL convention), the flip of the model's own
Y-down, Z-forward output.
"""

from __future__ import annotations

import logging
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import mlx.core as mx
import numpy as np
from PIL import Image

from ..core.residency import Holding
from ..models.assets import ensure_geometry_files
from .classify import DEFAULT_CUT_FACTOR, DEFAULT_MIN_FACES, classify_cells

logger = logging.getLogger("mlxdraw.geometry")

# Vertices on the grid's longest side (the grid never upsamples).
GRID_LONG_SIDE = 512
# Cached predictions (~1.5 MB each at the full grid).
RESULT_CACHE_CAP = 4
DEFAULT_RESOLUTION_LEVEL = 9
DEFAULT_REFINE_STEPS = 3
# Model space (x right, y down, z forward) -> camera space (x right, y up,
# camera looks down -z).
Y_UP_FLIP = np.array([1.0, -1.0, -1.0], dtype=np.float32)
# Largest magnitude float16 holds; farther points are clamped, not infinite.
_F16_MAX = 60000.0


class GeometryUnavailableError(RuntimeError):
    """The MoGe runtime or weights failed to load or run."""


@dataclass(frozen=True)
class GeometryPrediction:
    """One image's coarse geometry, classified against its alpha."""

    width: int  # grid vertices per row
    height: int  # grid vertex rows
    source_width: int
    source_height: int
    intrinsics: np.ndarray  # (3, 3) float32, normalised to the image
    points: np.ndarray  # (height, width, 3) float16, camera space, Y up
    cells: np.ndarray  # (height - 1, width - 1) uint8 classification flags


Loader = Callable[[], Any]


def grid_size(width: int, height: int, long_side: int = GRID_LONG_SIDE) -> tuple[int, int]:
    """Grid vertex counts for an image: the longest side capped, aspect kept."""
    scale = min(1.0, long_side / max(width, height))
    return max(2, round(width * scale)), max(2, round(height * scale))


def _sample_indices(source: int, count: int) -> np.ndarray:
    """Source pixel index of each grid vertex, at the cell centres."""
    return np.minimum(((np.arange(count) + 0.5) * source / count).astype(int), source - 1)


def reduce_to_grid(
    points: np.ndarray,
    valid: np.ndarray,
    alpha: np.ndarray,
    long_side: int = GRID_LONG_SIDE,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Sample (H, W, ...) maps at the grid's vertices.

    Points and validity are sampled, never averaged, because an average
    across a depth jump is a point on no surface. Alpha is box-filtered so a
    thin visible feature stays visible.
    """
    height, width = valid.shape
    gw, gh = grid_size(width, height, long_side)
    rows, cols = _sample_indices(height, gh), _sample_indices(width, gw)
    small_alpha = np.asarray(
        Image.fromarray(alpha).resize((gw, gh), Image.Resampling.BOX), dtype=np.uint8
    )
    return points[np.ix_(rows, cols)], valid[np.ix_(rows, cols)], small_alpha


class GeometryService:
    """Image -> classified coarse geometry over a lazily loaded MoGe-3."""

    def __init__(self, loader: Loader | None = None):
        self._loader = loader or _load_predictor
        self._predictor: Any = None
        self._results: OrderedDict[tuple, GeometryPrediction] = OrderedDict()
        self.holding = Holding(
            "the 3D geometry model",
            weights_gb=4.7,
            work_gb=4.8,
            loaded=lambda: self.loaded,
            drop=self._drop,
        )

    def _drop(self) -> None:
        self._predictor = None

    @property
    def loaded(self) -> bool:
        return self._predictor is not None

    def predict(
        self,
        image: Image.Image,
        content_sha256: str,
        resolution_level: int = DEFAULT_RESOLUTION_LEVEL,
        refine: int = DEFAULT_REFINE_STEPS,
    ) -> GeometryPrediction:
        """Geometry of an RGBA image; `content_sha256` keys the result cache."""
        key = (content_sha256, resolution_level, refine)
        rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
        with self.holding.use():
            cached = self._results.get(key)
            if cached is not None:
                self._results.move_to_end(key)
                return cached
            predictor = self._ensure_loaded()
            try:
                output = predictor.infer(
                    np.ascontiguousarray(rgba[..., :3]),
                    resolution_level=resolution_level,
                    refine_steps=refine,
                )
                points = np.asarray(output["points"], dtype=np.float32)
                valid = np.asarray(output["mask"]).astype(bool)
                intrinsics = np.asarray(output["intrinsics"], dtype=np.float32)
            except Exception as exc:
                raise GeometryUnavailableError(f"geometry run failed: {exc}") from exc
            finally:
                # The run's transient peak is about twice the resident weights;
                # hand the buffer pool back so it cannot crowd out generation.
                mx.clear_cache()
            result = build_prediction(points, valid, intrinsics, rgba[..., 3])
            self._results[key] = result
            while len(self._results) > RESULT_CACHE_CAP:
                self._results.popitem(last=False)
            return result

    def _ensure_loaded(self) -> Any:
        if self._predictor is None:
            self.holding.before_load()
            try:
                self._predictor = self._loader()
            except Exception as exc:
                raise GeometryUnavailableError(
                    f"geometry model failed to load: {exc}"
                ) from exc
            logger.info("MoGe-3 loaded")
        return self._predictor


def build_prediction(
    points: np.ndarray,
    valid: np.ndarray,
    intrinsics: np.ndarray,
    alpha: np.ndarray,
    cut_factor: float = DEFAULT_CUT_FACTOR,
    min_faces: int = DEFAULT_MIN_FACES,
) -> GeometryPrediction:
    """Model output + sprite alpha -> wire-ready grid, points and cell flags."""
    source_height, source_width = valid.shape
    valid = valid & np.isfinite(points).all(axis=-1)
    grid_points, grid_valid, grid_alpha = reduce_to_grid(points, valid, alpha)
    cells = classify_cells(grid_points, grid_valid, grid_alpha, cut_factor, min_faces)
    camera = np.where(grid_valid[..., None], grid_points * Y_UP_FLIP, 0.0)
    camera = np.clip(camera, -_F16_MAX, _F16_MAX).astype(np.float16)
    height, width = grid_valid.shape
    return GeometryPrediction(
        width=width,
        height=height,
        source_width=source_width,
        source_height=source_height,
        intrinsics=intrinsics.reshape(3, 3).astype(np.float32),
        points=camera,
        cells=cells,
    )


def _load_predictor() -> Any:
    """The MoGe-3 predictor over the pinned local snapshot (no network)."""
    from mlx_vlm.models.moge3.generate import MoGe3Predictor
    from mlx_vlm.utils import load

    snapshot = ensure_geometry_files(allow_network=False)
    model, processor = load(str(snapshot))
    return MoGe3Predictor(model, processor)
