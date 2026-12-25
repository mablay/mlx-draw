"""Mesh-cell classification for a camera-projected point grid.

Every 2x2 vertex cell of the grid becomes one flag the client turns into
triangles (@doc docs/backend/geometry.md#cell-classification):

- `KEEP`: a surface cell, rendered as is;
- `CUT`: the cell spans a depth jump (or is floating debris). Dropping it
  leaves a hole, keeping it stretches the surface across the jump like a
  rubber sheet;
- `TRANSPARENT`: every corner has alpha 0, so the cell is backdrop and
  never becomes geometry;
- `INVALID`: a corner lies outside the depth model's own mask.

The rule is the exploration tool's edge-length rule made alpha-aware: an edge
is long when its 3D length exceeds a multiple of the median edge length, and
that median counts only edges between visible vertices, so a large
transparent backdrop cannot skew it.
"""

from __future__ import annotations

import numpy as np

KEEP = 0
CUT = 1
TRANSPARENT = 2
INVALID = 3

DEFAULT_CUT_FACTOR = 4.0
# A connected patch of surface cells smaller than this many triangles
# (two per cell) is floating debris from noisy depth and counts as cut.
DEFAULT_MIN_FACES = 100


def classify_cells(
    points: np.ndarray,
    valid: np.ndarray,
    alpha: np.ndarray,
    cut_factor: float = DEFAULT_CUT_FACTOR,
    min_faces: int = DEFAULT_MIN_FACES,
) -> np.ndarray:
    """Per-cell flags, a uint8 (H-1, W-1) array, for an (H, W, 3) point grid.

    `valid` (H, W) is the depth model's mask; `alpha` (H, W) is the sprite's
    alpha sampled at the grid (a vertex is visible when it is above 0).
    Edges that touch an invisible vertex never cut: the sprite's own alpha
    shapes the silhouette, and the depth at an invisible vertex is backdrop.
    """
    height, width = valid.shape
    if height < 2 or width < 2:
        return np.zeros((max(height - 1, 0), max(width - 1, 0)), dtype=np.uint8)
    grid = np.where(valid[..., None], points, 0.0).astype(np.float32)
    visible = valid & (alpha > 0)

    hdist = np.linalg.norm(np.diff(grid, axis=1), axis=-1)
    vdist = np.linalg.norm(np.diff(grid, axis=0), axis=-1)
    d_main = np.linalg.norm(grid[1:, 1:] - grid[:-1, :-1], axis=-1)
    d_anti = np.linalg.norm(grid[1:, :-1] - grid[:-1, 1:], axis=-1)

    h_both = visible[:, :-1] & visible[:, 1:]
    v_both = visible[:-1] & visible[1:]
    median = _median_edge(hdist[h_both], vdist[v_both])
    if median is None:  # nothing visible: fall back to every valid edge
        h_ok = valid[:, :-1] & valid[:, 1:]
        v_ok = valid[:-1] & valid[1:]
        median = _median_edge(hdist[h_ok], vdist[v_ok])
    if median is None:
        return np.full((height - 1, width - 1), INVALID, dtype=np.uint8)
    threshold = cut_factor * median

    cut_h = h_both & (hdist > threshold)
    cut_v = v_both & (vdist > threshold)
    cut_main = visible[1:, 1:] & visible[:-1, :-1] & (d_main > threshold)
    cut_anti = visible[1:, :-1] & visible[:-1, 1:] & (d_anti > threshold)
    long_edges = (
        cut_h[:-1, :] | cut_h[1:, :] | cut_v[:, :-1] | cut_v[:, 1:] | cut_main | cut_anti
    )

    corners_valid = valid[:-1, :-1] & valid[:-1, 1:] & valid[1:, :-1] & valid[1:, 1:]
    # Corner alpha, not validity, decides transparency: a cell outside the
    # model's mask but over visible pixels is invalid, never backdrop.
    transparent = (alpha[:-1, :-1] <= 0) & (alpha[:-1, 1:] <= 0)
    transparent &= (alpha[1:, :-1] <= 0) & (alpha[1:, 1:] <= 0)

    surface = corners_valid & ~long_edges & ~transparent
    debris = _small_components(surface, max(1, (min_faces + 1) // 2))

    flags = np.full(surface.shape, INVALID, dtype=np.uint8)
    flags[corners_valid] = CUT
    flags[surface & ~debris] = KEEP
    flags[transparent] = TRANSPARENT
    return flags


def _median_edge(*lengths: np.ndarray) -> float | None:
    joined = np.concatenate(lengths)
    return float(np.median(joined)) if joined.size else None


def _small_components(cells: np.ndarray, min_cells: int) -> np.ndarray:
    """Mask of `cells` in connected patches smaller than `min_cells`.

    Cells connect when they share a vertex (8-neighbourhood), which is how
    the triangles of two cells share an edge or a corner. The largest patch
    is never debris, so a small sprite is not erased by the size rule.
    """
    labels = _label(cells)
    counts = np.bincount(labels[cells])
    if counts.size == 0:
        return np.zeros_like(cells)
    counts[0] = 0
    small = counts < min_cells
    small[int(np.argmax(counts))] = False
    return cells & small[labels]


def _label(mask: np.ndarray) -> np.ndarray:
    """Label 8-connected patches of `mask`: 0 is background, 1.. are patches.

    Minimum-label propagation over the 3x3 neighbourhood with pointer
    jumping, which converges in a handful of rounds instead of the patch
    diameter.
    """
    height, width = mask.shape
    ids = np.arange(1, height * width + 1, dtype=np.int64).reshape(height, width)
    big = height * width + 1
    labels = np.where(mask, ids, big)
    while True:
        padded = np.pad(labels, 1, constant_values=big)
        best = labels
        for dy in range(3):
            for dx in range(3):
                best = np.minimum(best, padded[dy : dy + height, dx : dx + width])
        best = np.where(mask, best, big)
        # Pointer jumping: a label is the id of a cell in the same patch.
        flat = np.append(best.ravel(), big)
        jumped = np.where(mask, flat[best.ravel() - 1].reshape(best.shape), big)
        jumped = np.minimum(best, jumped)
        if np.array_equal(jumped, labels):
            break
        labels = jumped
    out = np.zeros((height, width), dtype=np.int64)
    present = np.unique(labels[mask])
    remap = np.zeros(big + 1, dtype=np.int64)
    remap[present] = np.arange(1, present.size + 1)
    out[mask] = remap[labels[mask]]
    return out
