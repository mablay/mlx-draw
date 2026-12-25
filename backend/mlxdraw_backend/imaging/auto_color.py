"""Auto-color: restore the source's smooth light and colour on a redraw.

The redraw drifts in brightness and colour toward the model's bias. The
correction is the blurred source minus the blurred redraw: it carries only
slow variation, so everything the model added in fine detail passes through.
The blur radius is picked automatically as the smallest of a fixed ladder
whose correction contains no edge (a moved high-contrast edge would show up
as a halo). Pure numpy: separable Gaussian with mirrored borders.
"""

from __future__ import annotations

import numpy as np

LADDER: tuple[int, ...] = (8, 12, 16, 20, 24, 32, 48)
# Clean means a ghost score below this (0-255 per 10 px).
GHOST_THRESHOLD = 13.0
# Border ignored by the ghost score (the sampler's feather zone).
GHOST_MARGIN = 40
_LUMA = np.array([0.299, 0.587, 0.114], dtype=np.float32)


def _gaussian_matrix(n: int, sigma: float) -> np.ndarray:
    """(n, n) matrix applying a 1-D Gaussian with mirrored borders.

    Taps reach 4 sigma; taps beyond an edge fold back by symmetric reflection
    (the edge pixel repeats), so the product with an image is the mirrored
    blur and every row sums to 1.
    """
    reach = int(np.ceil(4.0 * sigma))
    offsets = np.arange(-reach, reach + 1)
    kernel = np.exp(-0.5 * (offsets / sigma) ** 2)
    kernel /= kernel.sum()
    idx = np.arange(n)[:, None] + offsets[None, :]
    idx = np.mod(idx, 2 * n)
    idx = np.where(idx >= n, 2 * n - 1 - idx, idx)
    out = np.zeros((n, n), dtype=np.float32)
    rows = np.broadcast_to(np.arange(n)[:, None], idx.shape)
    np.add.at(out, (rows, idx), np.broadcast_to(kernel, idx.shape).astype(np.float32))
    return out


def gaussian_blur(img: np.ndarray, sigma: float) -> np.ndarray:
    """Per-channel Gaussian blur of (H, W, C) float32, borders mirrored."""
    h, w = img.shape[:2]
    tmp = np.tensordot(_gaussian_matrix(h, sigma), img, axes=(1, 0))  # (H, W, C)
    out = np.tensordot(_gaussian_matrix(w, sigma), tmp, axes=(1, 1))  # (W, H, C)
    return np.ascontiguousarray(out.transpose(1, 0, 2), dtype=np.float32)


def ghost_score(correction: np.ndarray) -> float:
    """99th percentile of the correction luminance's gradient (0-255 / 10 px)."""
    lum = correction @ _LUMA
    p = np.pad(lum, 1, mode="edge")
    gx = (p[:-2, 2:] + 2 * p[1:-1, 2:] + p[2:, 2:]) - (
        p[:-2, :-2] + 2 * p[1:-1, :-2] + p[2:, :-2]
    )
    gy = (p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) - (
        p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:]
    )
    g = np.hypot(gx, gy) / 8.0 * 10.0 * 255.0
    m = GHOST_MARGIN
    if g.shape[0] > 2 * m and g.shape[1] > 2 * m:
        g = g[m:-m, m:-m]
    return float(np.percentile(g, 99))


def choose_correction(
    source: np.ndarray, redraw: np.ndarray
) -> tuple[np.ndarray, int]:
    """Correction at the smallest clean ladder radius (largest if none)."""
    corr = np.zeros_like(redraw)
    radius = LADDER[-1]
    for radius in LADDER:
        corr = gaussian_blur(source, radius) - gaussian_blur(redraw, radius)
        if ghost_score(corr) < GHOST_THRESHOLD:
            break
    return corr, radius


def auto_color(
    source: np.ndarray, redraw: np.ndarray, mask: np.ndarray | None = None
) -> np.ndarray:
    """Redraw plus the slow-varying correction, weighted by the redraw mask.

    source/redraw: (H, W, 3) float [0, 1] at the same size. mask: optional
    (H, W) float [0, 1]; 0 leaves a pixel bit-identical to the redraw.
    """
    source = source.astype(np.float32, copy=False)
    redraw = redraw.astype(np.float32, copy=False)
    corr, _ = choose_correction(source, redraw)
    if mask is not None:
        w = mask.astype(np.float32)[:, :, None]
        out = np.clip(redraw + corr * w, 0.0, 1.0)
        return np.where(w > 0, out, redraw).astype(np.float32)
    return np.clip(redraw + corr, 0.0, 1.0).astype(np.float32)
