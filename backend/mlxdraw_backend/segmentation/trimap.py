"""Trimap construction for matting: plain numpy, testable without a model.

The trimap bounds the alpha: pixels far inside the selection are known
foreground, pixels far outside are known background, and only the band
around the edge is left for the matting model to decide.
"""

from __future__ import annotations

import numpy as np

# Width of the unknown band (px) when the matted crop's longest side sits at
# the cap; smaller crops get a proportionally narrower band.
BAND_AT_CAP = 40
MIN_BAND = 6
TRIMAP_UNKNOWN = 0.5


def band_width(longest_side: int, cap: int) -> int:
    """Unknown-band width for a crop whose longest side is `longest_side` px."""
    return max(MIN_BAND, round(BAND_AT_CAP * longest_side / cap))


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    """Binary dilation with a disk of `radius` px; (H, W) bool in and out.

    Each disk row is a horizontal run, evaluated with a prefix sum and OR-ed
    into the vertically shifted result.
    """
    mask = mask > 0
    if radius <= 0 or not mask.any():
        return mask
    height, width = mask.shape
    padded = np.pad(mask, ((0, 0), (radius, radius)))
    csum = np.concatenate(
        [
            np.zeros((height, 1), dtype=np.int32),
            np.cumsum(padded, axis=1, dtype=np.int32),
        ],
        axis=1,
    )
    columns = np.arange(width)
    runs: dict[int, np.ndarray] = {}
    for half in {int(np.sqrt(radius * radius - dy * dy)) for dy in range(radius + 1)}:
        runs[half] = (
            csum[:, columns + radius + half + 1] - csum[:, columns + radius - half]
        ) > 0
    out = np.zeros_like(mask)
    for dy in range(-radius, radius + 1):
        run = runs[int(np.sqrt(radius * radius - dy * dy))]
        if dy >= 0:
            out[: height - dy] |= run[dy:]
        else:
            out[-dy:] |= run[: height + dy]
    return out


def erode(mask: np.ndarray, radius: int) -> np.ndarray:
    """Binary erosion with a disk of `radius` px; the image border is background."""
    padded = np.pad(mask > 0, radius)
    return ~dilate(~padded, radius)[
        radius : radius + mask.shape[0], radius : radius + mask.shape[1]
    ]


def build_trimap(binary: np.ndarray, band: int) -> np.ndarray:
    """(H, W) float trimap: 1 known foreground, 0 known background, 0.5 unknown.

    The unknown band is `band` px wide, centred on the mask edge.
    """
    half = max(band // 2, 1)
    trimap = np.full(binary.shape, TRIMAP_UNKNOWN, dtype=np.float32)
    trimap[~dilate(binary, half)] = 0.0
    trimap[erode(binary, half)] = 1.0
    return trimap
