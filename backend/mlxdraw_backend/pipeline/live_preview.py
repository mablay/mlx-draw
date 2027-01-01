"""The picture shown while a prompt is being typed: two steps on a small latent
(@doc docs/backend/live-preview.md)."""

from __future__ import annotations

import math
from collections.abc import Iterator

import mlx.core as mx
import numpy as np

from .bundle import SdxlBundle
from .inpaint import sdxl_time_ids
from .lcm import LcmSampler
from .metal_budget import apply_sampling_budget
from .schedules import sigma_at

# The smallest area that keeps objects whole.
AREA = 384 * 384
# The UNet halves the latent twice, so its sides are multiples of 4 cells.
ALIGNMENT = 32
# The second step sits low: it cleans the first one up instead of redrawing it.
TIMESTEPS = (999, 249)


def preview_dims(width: int, height: int) -> tuple[int, int]:
    """The preview's (width, height) for a final picture of this size."""
    scale = math.sqrt(AREA / (width * height))

    def side(length: int) -> int:
        return max(1, round(length * scale / ALIGNMENT)) * ALIGNMENT

    return side(width), side(height)


def _averaging(big: int, small: int) -> mx.array:
    """Area averaging from `big` to `small` cells along one axis, whitened:
    unit noise stays independent unit noise, also where the sizes do not
    divide and neighbouring cells share a source cell."""
    edges = np.linspace(0, big, small + 1)
    cells = np.arange(big)
    upper = np.minimum(edges[1:, None], cells + 1)
    lower = np.maximum(edges[:-1, None], cells)
    weights = np.clip(upper - lower, 0, None)
    values, vectors = np.linalg.eigh(weights @ weights.T)
    whitened = vectors @ np.diag(values**-0.5) @ vectors.T @ weights
    return mx.array(whitened.astype(np.float32))


def shrink_noise(noise: mx.array, height: int, width: int) -> mx.array:
    """The (1, H, W, C) noise of the final picture at `height` x `width`
    cells, so that both pictures start from the same coarse pattern."""
    rows = _averaging(noise.shape[1], height)
    columns = _averaging(noise.shape[2], width)
    return mx.einsum("ya,xb,nabc->nyxc", rows, columns, noise)


def preview_latents(
    bundle: SdxlBundle,
    conditioning: tuple[mx.array, mx.array],
    seed: int,
    width: int,
    height: int,
) -> Iterator[mx.array]:
    """The clean latent after each step, for a final picture of `width` x
    `height` pixels. A step runs only when it is asked for."""
    apply_sampling_budget()
    sampler = LcmSampler(bundle)
    small_width, small_height = preview_dims(width, height)
    encoded, pooled = conditioning
    # The model is told the final size, not the small one.
    text_time = (pooled, mx.array([sdxl_time_ids(height, width)]))
    sigmas = [sigma_at(t, sampler.table) for t in TIMESTEPS]

    # Both draws now: the generator's state is not ours between the steps.
    mx.random.seed(seed)
    noises = [
        shrink_noise(
            mx.random.normal((1, height // 8, width // 8, 4)),
            small_height // 8,
            small_width // 8,
        )
        for _ in TIMESTEPS
    ]
    mx.eval(noises)
    x = noises[0] * math.sqrt(1.0 + sigmas[0] ** 2)
    for i, sigma in enumerate(sigmas):
        if i > 0:
            x = x + noises[i] * sigma
        x = sampler.predict_x0(x, sigma, i, len(sigmas), encoded, text_time)
        mx.eval(x)
        yield x
