"""Auto-color: keep the source's light and colour on a redraw.

Two steps around the model, both pure numpy:

- `Stretch` shows the model the source at full contrast in each colour
  channel, so haze or tinted light does not confuse it, and takes the
  stretch out of the result again.
- `auto_color` measures how far the redraw's colours drifted from the
  source, area by area, and corrects that.

@doc docs/backend/auto-color.md
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

# --- contrast stretch ---------------------------------------------------------

# The darkest and brightest share of a channel (percent) is left out when its
# range is measured; the range is stretched to SPAN, at most by MAX_GAIN.
TAIL = 0.5
SPAN = 0.94
MAX_GAIN = 3.0
# A redrawn value this close to the end of the scale counts as cut off there:
# from 0 at the first distance to fully at the second.
CUT_FROM, CUT_FULL = 0.2, 0.05


@dataclass(frozen=True)
class Stretch:
    """Per colour channel: shown to the model = pixels * gain + offset."""

    gain: np.ndarray  # (3,)
    offset: np.ndarray  # (3,)

    @classmethod
    def of(cls, pixels: np.ndarray) -> Stretch:
        """The stretch that gives (H, W, 3) pixels in [0, 1] full contrast."""
        low, high = np.percentile(pixels, (TAIL, 100.0 - TAIL), axis=(0, 1))
        gain = np.clip(SPAN / np.maximum(high - low, 1e-3), 1.0, MAX_GAIN)
        offset = 0.5 - (low + high) / 2.0 * gain
        return cls(gain.astype(np.float32), offset.astype(np.float32))

    def apply(self, pixels: np.ndarray) -> np.ndarray:
        return np.clip(pixels * self.gain + self.offset, 0.0, 1.0).astype(np.float32)

    def undo(self, picture: np.ndarray) -> np.ndarray:
        restored = (picture - self.offset) / self.gain
        return np.clip(restored, 0.0, 1.0).astype(np.float32)

    def undo_redraw(self, redraw: np.ndarray, source: np.ndarray) -> np.ndarray:
        """`undo`, and the source's small lights and shadows beyond the
        stretched range get back what was cut off, where the redraw also
        reaches the end of the scale."""
        cut = source - self.undo(self.apply(source))
        distance = np.where(cut > 0.0, 1.0 - redraw, redraw)
        share = np.clip((CUT_FROM - distance) / (CUT_FROM - CUT_FULL), 0.0, 1.0)
        restored = self.undo(redraw) + cut * share
        return np.clip(restored, 0.0, 1.0).astype(np.float32)


# --- colour correction --------------------------------------------------------

# Lengths in render pixels. The picture's sides are multiples of CELL.
CELL = 8  # the correction is worked out for cells of this size
SHRINK = 4  # small features are removed at 1/SHRINK size
MEDIAN = 36  # features narrower than about half of this do not count
RADIUS = 24.0  # how far the correction averages (Gaussian sigma)
# Colour distances in [0, 1] units.
TONE = 0.10  # how alike two colours are to belong to the same area
PLAUSIBLE = 0.15  # larger differences are changed content rather than drift
# The share of comparable surroundings below which the correction fades out.
TRUST_FLOOR = 0.05


def _shrink(img: np.ndarray, factor: int) -> np.ndarray:
    """Mean of every factor x factor block of (H, W, C)."""
    h, w, c = img.shape
    blocks = img.reshape(h // factor, factor, w // factor, factor, c)
    return blocks.mean(axis=(1, 3), dtype=np.float32)


def _median(img: np.ndarray, size: int) -> np.ndarray:
    """Per-channel median over a size x size window (odd), borders mirrored."""
    reach = size // 2
    padded = np.pad(img, ((reach, reach), (reach, reach), (0, 0)), mode="symmetric")
    windows = np.lib.stride_tricks.sliding_window_view(padded, (size, size), axis=(0, 1))
    middle = size * size // 2
    flat = windows.reshape(*img.shape, size * size)
    return np.partition(flat, middle, axis=-1)[..., middle]


def _simplified(img: np.ndarray) -> np.ndarray:
    """1/SHRINK size without small features; large outlines stay sharp."""
    return _median(_shrink(img, SHRINK), MEDIAN // SHRINK | 1)


def _likeness(a: np.ndarray, b: np.ndarray, spread: float) -> np.ndarray:
    """1 for equal colours, falling towards 0 over a distance of `spread`."""
    d = a - b
    return np.exp(np.einsum("...c,...c->...", d, d) * (-0.5 / spread**2))


def _enlarge(img: np.ndarray, factor: int) -> np.ndarray:
    """Bilinear enlargement of (H, W, C), clamped at the borders."""
    for axis in (0, 1):
        size = img.shape[axis]
        at = (np.arange(size * factor, dtype=np.float32) + 0.5) / factor - 0.5
        at = np.clip(at, 0.0, size - 1)
        first = np.floor(at).astype(np.int64)
        part = (at - first).astype(np.float32)
        part = part[:, None, None] if axis == 0 else part[None, :, None]
        after = np.take(img, np.minimum(first + 1, size - 1), axis=axis)
        img = np.take(img, first, axis=axis) * (1.0 - part) + after * part
    return img


def _average_by_area(
    colours: np.ndarray, drift: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """The drift averaged over nearby cells of like colour, and the share of
    those cells whose drift is plausible."""
    h, w = drift.shape[:2]
    sigma = RADIUS / CELL
    reach = int(np.ceil(2.5 * sigma))
    plausible = _likeness(drift, np.zeros_like(drift), PLAUSIBLE) + 1e-4

    border = ((reach, reach), (reach, reach))
    near_colours = np.pad(colours, (*border, (0, 0)), mode="symmetric")
    near_drift = np.pad(drift, (*border, (0, 0)), mode="symmetric")
    near_plausible = np.pad(plausible, border, mode="symmetric")

    alike = np.zeros((h, w), np.float32)
    counted = np.zeros((h, w), np.float32)
    total = np.zeros_like(drift)
    for y in range(-reach, reach + 1):
        for x in range(-reach, reach + 1):
            at = (slice(reach + y, reach + y + h), slice(reach + x, reach + x + w))
            near = float(np.exp(-(y * y + x * x) / (2.0 * sigma**2)))
            weight = near * _likeness(near_colours[at], colours, TONE)
            alike += weight
            weight = weight * near_plausible[at]
            counted += weight
            total += weight[..., None] * near_drift[at]
    average = total / (counted + TRUST_FLOOR * alike)[..., None]
    return average, counted / alike


def _to_full_size(
    correction: np.ndarray, trust: np.ndarray, colours: np.ndarray, guide: np.ndarray
) -> np.ndarray:
    """Every pixel takes the correction of the surrounding cells that have its
    own colour in `guide`, so the correction ends at the outlines."""
    h, w = guide.shape[:2]
    rows = (np.arange(h) + 0.5) / CELL - 0.5
    cols = (np.arange(w) + 0.5) / CELL - 0.5
    row0, col0 = np.floor(rows).astype(int), np.floor(cols).astype(int)
    counted = np.zeros((h, w, 1), np.float32)
    out = np.zeros((h, w, correction.shape[2]), np.float32)
    for y in range(-1, 3):
        for x in range(-1, 3):
            cells = np.ix_(
                np.clip(row0 + y, 0, correction.shape[0] - 1),
                np.clip(col0 + x, 0, correction.shape[1] - 1),
            )
            near = np.outer(
                np.exp(-((rows - row0 - y) ** 2) / 1.28),
                np.exp(-((cols - col0 - x) ** 2) / 1.28),
            ).astype(np.float32)
            weight = _likeness(colours[cells], guide, TONE) + 1e-3
            weight = (weight * near * (TRUST_FLOOR + trust[cells]))[..., None]
            out += weight * correction[cells]
            counted += weight
    return out / counted


def auto_color(source: np.ndarray, redraw: np.ndarray) -> np.ndarray:
    """The redraw with the source's colours, area by area.

    source/redraw: (H, W, 3) float [0, 1] at the same size, sides multiples
    of CELL. The caller pastes the result over the source, which keeps
    preserved pixels exact.
    """
    simple = _simplified(redraw.astype(np.float32, copy=False))
    drift = _simplified(source.astype(np.float32, copy=False)) - simple
    colours = _shrink(simple, CELL // SHRINK)
    correction, trust = _average_by_area(colours, _shrink(drift, CELL // SHRINK))
    full = _to_full_size(correction, trust, colours, _enlarge(simple, SHRINK))
    return np.clip(redraw + full, 0.0, 1.0).astype(np.float32)
