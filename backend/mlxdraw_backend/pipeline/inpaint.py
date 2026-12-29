"""Masked redraw: mask geometry, conditioning and the masked sampling loop.

- The change mask acts only in the sampling loop. An SDXL base checkpoint
  has 4 latent input channels, so the UNet never sees the mask. Each step
  blends the source back in where the mask keeps it (blended latent
  diffusion, Avrahami et al., arXiv 2206.02779). The mask can differ per
  step: a block released only from some step on is held at the source until
  then, so it keeps what is already visible at that noise level.
- A partial change comes from a later start step, not from a grey mask:
  mixing old and new content at every step blurs fine detail.
- The mask arrives at the extract's exact pixel size. It is read once per
  sampler block, or downscaled bilinearly (half-pixel centers) to latent
  resolution. This runs in numpy; the runtime has no torch.
- The VAE encode takes the posterior mean, scaled by SDXL's 0.13025.
- **The VAE expects pixels in [-1, 1], NOT [0, 1].** Feeding [0, 1] raises
  no error but lifts the decoded output by about +0.3: washed-out fills and
  a white halo along feathered edges. encode_composite() does the rescale.
- MLX random numbers differ from torch's, so a seed never gives the same
  pixels as a torch implementation.
"""

from __future__ import annotations

import math
import time

import mlx.core as mx
import numpy as np

from .fp16_vae import encode_checked
from .lcm import CancelledGeneration

# ---------------------------------------------------------------------------
# Mask / pixel geometry
# ---------------------------------------------------------------------------


def _edge_ramp(length: int, feather: int) -> np.ndarray:
    """1D weights rising linearly to 1 over `feather` px from both ends."""
    if feather <= 0:
        return np.ones(length, dtype=np.float32)
    feather = min(feather, length)
    from_start = np.arange(1, length + 1, dtype=np.float32) / feather
    rising = np.minimum(from_start, 1.0)
    return rising * rising[::-1]


def feathered_frame(width: int, height: int, feather: int) -> np.ndarray:
    """Full-coverage (H, W) mask whose four edges fade over `feather` px.

    1.0 = repaint, towards 0 = keep. The two axes multiply, so corners fade
    in both directions.
    """
    return np.outer(_edge_ramp(height, feather), _edge_ramp(width, feather))


def _bilinear_axis(src: np.ndarray, in_size: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Half-pixel-center bilinear sampling along one axis.

    Output coordinate j maps to source j' = (j + 0.5) * in/out - 0.5, clamped
    into [0, in-1]; returns (floor index, next index, fractional weight).
    """
    s = np.clip(src, 0.0, in_size - 1)
    j0 = np.floor(s).astype(np.int64)
    j1 = np.minimum(j0 + 1, in_size - 1)
    return j0, j1, (s - j0).astype(np.float32)


def resize_bilinear(arr: np.ndarray, height: int, width: int) -> np.ndarray:
    """Bilinear resize of a (H, W) float32 mask (half-pixel centers).

    Clamped sampling at the borders (no antialias), separable over the two
    axes — the standard bilinear convention the mask geometry was validated
    with.
    """
    h_in, w_in = arr.shape
    arr = arr.astype(np.float32)
    x0, x1, wx = _bilinear_axis(
        (np.arange(width, dtype=np.float32) + 0.5) * (w_in / width) - 0.5, w_in
    )
    y0, y1, wy = _bilinear_axis(
        (np.arange(height, dtype=np.float32) + 0.5) * (h_in / height) - 0.5, h_in
    )
    cols = arr[:, x0] * (1.0 - wx) + arr[:, x1] * wx  # (H_in, W_out)
    return cols[y0, :] * (1.0 - wy[:, None]) + cols[y1, :] * wy[:, None]


def _box_mean(a: np.ndarray, axis: int, r: int) -> np.ndarray:
    """Edge-replicated box mean over a (2r+1) window along `axis` (O(n))."""
    size = a.shape[axis]
    window = 2 * r + 1
    head = np.repeat(np.take(a, [0], axis=axis), r, axis=axis)
    tail = np.repeat(np.take(a, [-1], axis=axis), r, axis=axis)
    padded = np.concatenate([head, a, tail], axis=axis)
    cs = np.cumsum(padded, axis=axis, dtype=np.float64)
    cs = np.concatenate([np.zeros_like(np.take(cs, [0], axis=axis)), cs], axis=axis)
    hi = np.take(cs, np.arange(window, window + size), axis=axis)
    lo = np.take(cs, np.arange(0, size), axis=axis)
    return ((hi - lo) / window).astype(np.float32)


def soften_mask(mask: np.ndarray, radius: int) -> np.ndarray:
    """Blur a raw mask so hard silhouette edges become linear ramps.

    Separable box blur of half-radius ≈ feather/2 px, giving an edge ramp
    ≈ feather px wide: a full-coverage mask is unchanged (replicated borders
    keep 1.0), a sprite silhouette gains soft repaint edges that blend into
    the preserved surroundings. Values stay in [0, 1]; the slight bleed just
    outside the silhouette is what makes the fill merge seamlessly.
    """
    if radius <= 0:
        return mask.astype(np.float32)
    r = max(1, radius // 2)
    out = _box_mean(mask.astype(np.float32), 0, r)
    return _box_mean(out, 1, r)


# ---------------------------------------------------------------------------
# Conditioning
# ---------------------------------------------------------------------------


def sdxl_time_ids(height: int, width: int) -> list[float]:
    """SDXL adm defaults: (H, W, 0, 0, H, W) — target = original size."""
    return [float(height), float(width), 0.0, 0.0, float(height), float(width)]


def encode_composite(bundle, pixels: np.ndarray) -> mx.array:
    """VAE-encode a composite to the scaled (raw eps-space) latent, fp32.

    The vendored MLX autoencoder expects pixels in [-1, 1]; feeding [0, 1]
    produced a systematically too-bright latent (decode ~+0.3 mean lift), the
    white-feather-halo bug in the app use-case runs. Encode is the posterior
    mode (mean); the result carries the 0.13025 scaling. The encode goes
    through the fp16 fast path with an fp32 fallback for overflow-prone VAEs
    (pipeline.fp16_vae.encode_checked).
    """
    return encode_checked(bundle, pixels)


# ---------------------------------------------------------------------------
# Sampling (masked inpaint loop)
# ---------------------------------------------------------------------------


# The sampler's block, in pixels.
BLOCK = 8


def block_max(values: np.ndarray) -> np.ndarray:
    """The largest value in each sampler block, (H/8, W/8)."""
    h, w = values.shape
    return values.reshape(h // BLOCK, BLOCK, w // BLOCK, BLOCK).max(axis=(1, 3))


def ramp_start_steps(mask: np.ndarray, steps: int) -> np.ndarray:
    """The step from which each latent block is redrawn, (H/8, W/8) int.

    The mask's range is divided evenly over the run: 1 starts at step 0, a
    lower value later, and 0 gets `steps`, which is never reached. A block
    counts by its highest value.
    @doc docs/backend/generation.md#masked-redraw-conditioning
    """
    nearest = block_max(mask)
    # The small addend keeps values on a band's edge in the later band.
    band = np.minimum(np.floor((1.0 - nearest) * steps + 1e-6), steps - 1).astype(int)
    return np.where(nearest > 0, band, steps)


def ramp_paste_weight(ramp: np.ndarray) -> np.ndarray:
    """How strongly the decode is pasted over the source: fully down to half
    the ramp, then fading to 0. A late start already weakens the change, so a
    weight equal to the ramp would weaken it twice."""
    return np.clip(2.0 * ramp, 0.0, 1.0).astype(np.float32)


def step_masks(start_steps: np.ndarray, total: int) -> list[mx.array]:
    """One solid latent mask per step: 1 where a block's start step is
    reached. A start step of `total` or more is never reached."""
    return [mx.array((start_steps <= i).astype(np.float32)) for i in range(total)]


def _mix(changed: mx.array, kept: mx.array, mask: mx.array) -> mx.array:
    """`changed` where the mask is 1, `kept` where it is 0."""
    return changed * mask + kept * (1.0 - mask)


def sample_inpaint(
    lcm,
    latent_orig: mx.array,
    denoise_masks: list[mx.array],
    sigmas: list[float],
    conditioning: mx.array,
    text_time,
    noise: mx.array,
    step_times: list[float] | None = None,
    on_step=None,
    cancel=None,
) -> tuple[list[mx.array], mx.array]:
    """Masked sampling: blended latent diffusion over the `lcm` loop.

    lcm: pipeline.lcm.LcmSampler (provides predict_x0, sigma_max).
    latent_orig: (1, H, W, 4) fp32 scaled-space composite latent.
    denoise_masks: one (H/8, W/8) float32 mask per step at LATENT resolution,
    1 = repaint: the same mask at every step (the pixel mask downscaled
    bilinearly, see resize_bilinear), or masks that grow (step_masks).
    sigmas: the schedule, starting at the redraw start
    sigma and ending at 0.

    The kept area is replaced twice per step: before the prediction by the
    source at the step's noise level (always the same noise tensor), after
    it by the clean source.

    on_step/cancel: same semantics as LcmSampler.sample (per-step preview
    hook / cancellation predicate); each step is mx.eval'd when timing is
    recorded.

    Returns (frames, final) — per-step blended x0 predictions and the final
    latent (unmasked region == latent_orig bitwise).
    """
    source = latent_orig.astype(mx.float32)
    noise = noise.astype(mx.float32)
    total = len(sigmas) - 1
    assert len(denoise_masks) == total

    # A full denoise starts from noise at the model's total variance, a
    # partial one from the source noised to the start sigma.
    start = sigmas[0]
    full_denoise = start >= lcm.sigma_max * (1.0 - 1e-5)
    x = source + noise * (math.hypot(1.0, start) if full_denoise else start)

    frames: list[mx.array] = []
    for i in range(total):
        if cancel is not None and cancel():
            raise CancelledGeneration(f"cancelled before step {i} of {total}")
        began = time.time()
        sigma, sigma_next = sigmas[i], sigmas[i + 1]
        mask = denoise_masks[i][:, :, None]  # broadcast over batch & channels

        x = _mix(x, source + noise * sigma, mask)
        x0 = lcm.predict_x0(x, sigma, i, total, conditioning, text_time)
        x0 = _mix(x0, source, mask)
        frames.append(x0)
        x = x0
        if sigma_next > 0:
            x = x0 + mx.random.normal(x0.shape) * sigma_next

        preview = on_step(i, x0) if on_step is not None else None
        if step_times is not None:
            mx.eval(x, *([preview] if preview is not None else []))
            step_times.append(time.time() - began)
    return frames, frames[-1] if frames else x


def preservation_report(
    final: mx.array, latent_orig: mx.array, mask: np.ndarray
) -> dict[str, float]:
    """Quantify unmasked-region preservation + repaint magnitude."""
    diff = np.abs(np.asarray(final[0]) - np.asarray(latent_orig[0]))
    preserved = mask == 0.0
    stats: dict[str, float] = {
        "preserved_max_abs_diff": float(diff.max(axis=-1)[preserved].max())
        if preserved.any()
        else 0.0,
        "masked_mean_abs_diff": float(diff.mean(axis=-1)[mask > 0].mean())
        if (mask > 0).any()
        else 0.0,
    }
    return stats
