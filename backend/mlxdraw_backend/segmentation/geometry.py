"""Pure mask geometry for the entity-mask segmentation surface.

Plain numpy only — the invariants are testable without the SAM checkpoint or
MLX: the coverage ratio, and the mask bounding-box crop with padding that
names the cut-out sprite's source rectangle.
"""

from __future__ import annotations

import numpy as np
from PIL import Image

# Mask bounding-box padding (px): a small margin around the entity so the
# cut keeps a sliver of context at the silhouette edge.
CROP_PADDING = 3


def binary_coverage(binary: np.ndarray) -> float:
    """Share of pixels covered by a {0, 1} mask."""
    return float(np.count_nonzero(binary > 0.5)) / float(binary.size)


def mask_crop_box(
    binary: np.ndarray, padding: int = CROP_PADDING
) -> tuple[int, int, int, int]:
    """Bounding box (x, y, width, height) of a non-empty {0, 1} mask.

    Grown by `padding` on every side and clamped to the image bounds, so the
    cut rectangle always stays inside the source raster.
    """
    ys, xs = np.nonzero(binary > 0.5)
    if ys.size == 0:
        raise ValueError("mask_crop_box requires a non-empty mask")
    height, width = binary.shape
    x0 = max(int(xs.min()) - padding, 0)
    y0 = max(int(ys.min()) - padding, 0)
    x1 = min(int(xs.max()) + 1 + padding, width)
    y1 = min(int(ys.max()) + 1 + padding, height)
    return (x0, y0, x1 - x0, y1 - y0)


def crop_mask(mask: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray:
    """Crop a (H, W) mask to a `mask_crop_box` rectangle."""
    x, y, width, height = box
    return mask[y : y + height, x : x + width]


def resize_alpha(alpha: np.ndarray, width: int, height: int) -> np.ndarray:
    """Bilinear resize of an alpha matte to the image raster, clipped to [0, 1]."""
    resized = Image.fromarray(alpha.astype(np.float32)).resize(
        (width, height), Image.Resampling.BILINEAR
    )
    return np.clip(np.asarray(resized, dtype=np.float32), 0.0, 1.0)
