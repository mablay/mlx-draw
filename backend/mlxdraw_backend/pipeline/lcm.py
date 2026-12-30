"""`lcm` sampling over an SDXL MLX bundle.

Math conventions:

- Latents live in raw eps space: x = x0 + eps*sigma, where x0 is the
  scaled VAE latent (encoder mean * 0.13025 — the SDXL LatentFormat has no
  shift, matching the vendored MLX autoencoder convention).
- Initial latent (txt2img, full denoise): x = noise * sqrt(1 + sigma_max^2)
  (the epsilon-prediction noise scaling on a zero latent).
- Each lcm step: denoised = model(x, sigma) where model = calculate_denoised:
      xc  = x / sqrt(sigma^2 + 1)          (sigma_data=1 input scaling)
      eps = unet(xc, t)                    t = nearest log-sigma table index
      x0  = x - eps * sigma                (eps->x0 denoised estimate)
  then the lcm renoise:
      x = x0
      if sigma_next > 0: x = x0 + randn * sigma_next  (fresh renoise)
  The final step lands on sigma_next == 0 so x = x0 exactly.
- cfg 1: single positive UNet pass (the negative is skipped).
"""

from __future__ import annotations

import math
import time

import mlx.core as mx

from .bundle import SdxlBundle
from .controlnet import ControlSpec
from .schedules import (
    sched_exponential,
    sched_lcm_uniform,
    sched_normal,
    sdxl_sigmas,
    timestep_nearest,
)

_SCHEDULES = {
    "normal": sched_normal,
    "exponential": sched_exponential,
    "lcm_uniform": sched_lcm_uniform,
}


class CancelledGeneration(Exception):
    """Raised by sample() when the cancel predicate fires.

    The JobManager catches this at the step boundary: an MLX step is one UNet
    forward eval'd atomically, so the step boundary is the natural
    cancellation granularity.
    """


class LcmSampler:
    """`lcm` sampler over an :class:`SdxlBundle`."""

    def __init__(self, bundle: SdxlBundle, control: ControlSpec | None = None):
        self.bundle = bundle
        self.control = control
        table = sdxl_sigmas()
        self.sigma_min = float(table[0])
        self.sigma_max = float(table[-1])
        self.table = table

    def schedule(
        self,
        kind: str,
        steps: int,
        end_timestep: int = 0,
        slope: float = 1.0,
        start_sigma: float | None = None,
    ) -> list[float]:
        """Sigmas for a schedule kind; see pipeline.schedules for the table.

        start_sigma (redraw start point) is exponential-only.
        """
        if kind not in _SCHEDULES:
            raise ValueError(f"unknown schedule kind {kind!r}")
        if kind == "exponential":
            return sched_exponential(
                self.table, steps, end_timestep, slope, start_sigma
            )
        if start_sigma is not None:
            raise ValueError(f"start_sigma is exponential-only, not {kind!r}")
        return _SCHEDULES[kind](self.table, steps)

    def initial_latent(self, latent_shape: tuple[int, int], seed: int) -> mx.array:
        """txt2img x_T in raw eps space: zeros latent + noise*sqrt(1+sigma_max^2)."""
        mx.random.seed(seed)
        noise = mx.random.normal((1, *latent_shape, 4))
        return (noise * math.sqrt(1.0 + self.sigma_max**2)).astype(mx.float32)

    def eps(
        self,
        xc: mx.array,
        t: int,
        step_index: int,
        total_steps: int,
        conditioning: mx.array,
        text_time: tuple[mx.array, mx.array],
    ) -> mx.array:
        """One UNet prediction, with ControlNet residuals inside its window."""
        timestep = mx.array([t])
        control = self.control
        if control is None or not control.active(step_index, total_steps):
            return self.bundle.unet(
                xc, timestep, encoder_x=conditioning, text_time=text_time
            )
        control.check_shape(xc.shape)
        assert control.net is not None  # set before sampling
        down, mid = control.net(
            xc,
            timestep,
            conditioning,
            text_time,
            control.conditions,
            control.control_types,
            control.scale_at(step_index, total_steps),
        )
        return self.bundle.unet(
            xc,
            timestep,
            encoder_x=conditioning,
            text_time=text_time,
            down_residuals=down,
            mid_residual=mid,
        )

    def predict_x0(
        self,
        x: mx.array,
        sigma: float,
        step_index: int,
        total_steps: int,
        conditioning: mx.array,
        text_time: tuple[mx.array, mx.array],
    ) -> mx.array:
        """The clean-latent estimate for a noisy latent at `sigma` (fp32)."""
        scaled = (x / math.sqrt(sigma * sigma + 1.0)).astype(self.bundle.dtype)
        t = timestep_nearest(sigma, self.table)
        eps = self.eps(scaled, t, step_index, total_steps, conditioning, text_time)
        return x - eps.astype(mx.float32) * sigma

    def sample(
        self,
        x: mx.array,
        sigmas: list[float],
        conditioning: mx.array,
        text_time: tuple[mx.array, mx.array],
        step_times: list[float] | None = None,
        on_step=None,
        cancel=None,
    ):
        """Run the lcm loop; returns (frames, frame_extras).

        step_times: optional list filled with per-step wall seconds; each step
        is mx.eval'd when timing is recorded (materialization only — the lazy
        graph would otherwise collapse all step time into the final decode).

        on_step: callback(i, x0) -> mx.array | None (per-step preview hook,
        firing after every model call). Any returned lazy array (e.g. a TAESD
        preview decode) is evaluated in the SAME step boundary as eps/x_t, so
        its cost lands inside that step's timing.

        cancel: optional zero-arg predicate checked at the top of every step;
        when truthy raises CancelledGeneration. Partial results are discarded
        (anything already eval'd, e.g. previews, stays valid).
        """
        steps = [(s, sigmas[i + 1]) for i, s in enumerate(sigmas[:-1])]
        frames: list[mx.array] = []
        frame_extras: list = []
        x_t = x
        for i, (s, s_next) in enumerate(steps):
            if cancel is not None and cancel():
                raise CancelledGeneration(f"cancelled before step {i} of {len(steps)}")
            t0 = time.time()
            x0 = self.predict_x0(x_t, s, i, len(steps), conditioning, text_time)
            if s_next > 0:
                noise = mx.random.normal(x0.shape)
                x_t = x0 + noise * s_next
            else:
                x_t = x0
            extra = None
            if on_step is not None:
                extra = on_step(i, x0)
            frame_extras.append(extra)
            if step_times is not None:
                mx.eval(x_t, *([extra] if extra is not None else []))
                step_times.append(time.time() - t0)
            frames.append(x0)
        return frames, frame_extras
