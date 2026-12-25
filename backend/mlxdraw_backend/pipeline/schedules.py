"""Sigma tables and schedules for SDXL/EPS.

Math conventions (SDXL epsilon-prediction, discrete 1000-step training):

- betas = linspace(linear_start**0.5, linear_end**0.5, 1000, float64)**2
  (ldm "linear" beta schedule); SDXL EPS: linear 0.00085 -> 0.012.
- sigmas = sqrt((1 - alphas_cumprod) / alphas_cumprod); sigma_min = sigmas[0]
  (t=0), sigma_max = sigmas[999] (t=999). zsnr=False.
- "normal": the sigmas at linspace(999, 0, steps) + final 0.
- "exponential": exp(linspace(log(sigma_max), log(sigma_min), steps))
  + final 0. Optional `end_timestep` floor (e.g. the tuned 20/50) moves the
  last UNet call up off the near-clean sigma_min polish pass; `slope` bends
  the degradation towards the offset in log-sigma space (slope=1 is plain
  log-even spacing). Optional `start_sigma` (redraw) replaces sigma_max as
  the first sigma — capped at sigma_max, and it must stay above the floor.
  With slope=1, a log-even schedule from the reference schedule's i-th
  sigma with `steps - i` points equals that schedule sliced at i.
- "lcm_uniform": diffusers LCMScheduler convention (DMD2-native).
- timestep(sigma) = argmin |log sigma - log sigmas_table| (nearest index).
"""

from __future__ import annotations

import math

import numpy as np

LINEAR_START = 0.00085
LINEAR_END = 0.012
N_TRAIN = 1000


def sdxl_sigmas() -> np.ndarray:
    """SDXL EPS sigma table (1000 entries, t=0 .. t=999)."""
    betas = (
        np.linspace(LINEAR_START**0.5, LINEAR_END**0.5, N_TRAIN, dtype=np.float64) ** 2
    )
    alphas_cumprod = np.cumprod(1.0 - betas)
    return np.sqrt((1.0 - alphas_cumprod) / alphas_cumprod)


def timestep_nearest(sigma: float, sigmas: np.ndarray) -> int:
    """UNet timestep for a sigma: nearest log-sigma table index."""
    log_sigmas = np.log(sigmas)
    return int(np.abs(math.log(sigma) - log_sigmas).argmin())


def sigma_at(t: float, sigmas: np.ndarray) -> float:
    """Sigma at a (possibly fractional) timestep: linear in log-sigma, clamped
    to the table's ends."""
    return float(np.exp(np.interp(t, np.arange(len(sigmas)), np.log(sigmas))))


def sched_normal(sigmas_table: np.ndarray, steps: int) -> list[float]:
    """The "normal" schedule: evenly spaced timesteps from the noisiest table
    entry down to the cleanest, then the final 0."""
    evenly_spaced = np.linspace(len(sigmas_table) - 1, 0, steps)
    return [sigma_at(t, sigmas_table) for t in evenly_spaced] + [0.0]


def sched_exponential(
    sigmas_table: np.ndarray,
    steps: int,
    end_timestep: int = 0,
    slope: float = 1.0,
    start_sigma: float | None = None,
) -> list[float]:
    """The "exponential" schedule: log-even sigma spacing; append 0.

    end_timestep=0 keeps the last UNet call at sigma_min (t~0 — a near-clean
    polish pass); the tuned floor (e.g. 20) moves the last UNet call up off
    that polish pass.

    slope bends the degradation towards the offset (the last non-zero
    timestep) in log-sigma space:

        sigma_i = sigma_max * (sigma_end / sigma_max) ** (u_i ** (1 / slope))
        u_i = i / (steps - 1)

    slope=1 is the plain log-even spacing. slope>1 drops
    sigmas FASTER towards the offset; slope<1 lingers at high sigma.

    start_sigma (redraw) replaces sigma_max as the first sigma: values at or
    above sigma_max are capped to it (a full-denoise start); values at or
    below the floor sigma leave no denoise work and are rejected.
    """
    if slope <= 0:
        raise ValueError(f"slope must be > 0, got {slope}")
    sigma_end = sigma_at(end_timestep, sigmas_table)
    sigma_max = float(sigmas_table[-1])
    if start_sigma is not None:
        if start_sigma <= sigma_end:
            raise ValueError(
                f"start_sigma {start_sigma} must exceed the floor sigma {sigma_end}"
            )
        sigma_max = min(start_sigma, sigma_max)
    u = np.linspace(0.0, 1.0, steps)
    bend = u ** (1.0 / slope)
    sigs = sigma_max * (sigma_end / sigma_max) ** bend
    return sigs.tolist() + [0.0]


def sched_lcm_uniform(sigmas_table: np.ndarray, steps: int) -> list[float]:
    """diffusers LCMScheduler spacing: t = round((k+1)*N/steps) - 1, descending."""
    timesteps = [round((s + 1) * N_TRAIN / steps) - 1 for s in range(steps)][::-1]
    sigs = [float(sigmas_table[t]) for t in timesteps]
    return sigs + [0.0]
