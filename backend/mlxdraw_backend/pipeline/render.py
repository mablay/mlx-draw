"""Generation render orchestration: schedule -> sample -> decode.

Bundles the validated pipeline pieces into the two generation calls the
JobManager drives — txt2img and the masked redraw path. No transport
concerns here: progress/preview/cancel arrive as injected callbacks, the
cancel predicate is checked by the sampler at the step boundary, and the
result is a plain [0, 1] pixel image.

Rendering conventions carried from the validated pipeline:

- cfg 1: the distilled sampler takes a single positive UNet pass; a negative
  prompt is reported in token counts but never encoded or sampled (it cannot
  change the render).
- Conditioning time-ids use the SDXL adm defaults (H, W, 0, 0, H, W).
- fp16-VAE decode via `decode_checked` (fp32 fallback for overflow-prone VAEs);
  the JobManager casts the bundle's VAE to fp16 before rendering.
- Masked path (redraw): the composite is VAE-encoded to the
  deterministic posterior-mode latent and the sampler holds every step to
  it where the step's latent mask keeps it (see pipeline.inpaint) — the
  unmasked region is preserved bitwise and previews decode the blended x0,
  so they show the composite outside the mask while the fill evolves.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass, field

import mlx.core as mx
import numpy as np

from ..imaging.auto_color import Stretch, auto_color
from .bundle import SdxlBundle, count_prompt_tokens, text_conditioning
from .controlnet import ControlSpec
from .fp16_vae import decode_checked
from .inpaint import (
    encode_composite,
    preservation_report,
    resize_bilinear,
    sample_inpaint,
    sdxl_time_ids,
    step_masks,
)
from .lcm import CancelledGeneration, LcmSampler
from .metal_budget import apply_sampling_budget
from .schedules import timestep_nearest
from .taesd import TaesdPreviewer

logger = logging.getLogger("mlxdraw.render")


def _log_schedule(mode: str, sigmas: list[float], table: np.ndarray) -> None:
    """Debug: the UNet-call timesteps (the final sigma 0 is not a call)."""
    if not logger.isEnabledFor(logging.DEBUG):
        return
    calls = sigmas[:-1]
    logger.debug(
        "%s schedule: %d steps, start sigma %.4f, timesteps %s",
        mode,
        len(calls),
        calls[0],
        [timestep_nearest(s, table) for s in calls],
    )


@dataclass
class Txt2ImgRequest:
    """Fully resolved txt2img request (no defaults resolved at render time)."""

    width: int
    height: int
    seed: int
    prompt: str
    schedule_kind: str
    steps: int
    negative: str = ""
    timestep_offset: int = 0
    slope: float = 1.0
    preview_steps: frozenset[int] = frozenset()  # 1-based
    control: ControlSpec | None = None  # optional ControlNet
    # The encoded prompt, when the caller has it already.
    conditioning: tuple[mx.array, mx.array] | None = None


@dataclass
class Img2ImgRequest:
    """Fully resolved redraw request.

    pixels: (H, W, 3) float [0, 1] composite (the extract). mask: (H, W)
    float [0, 1] sampler mask in PIXEL space — 1 = repaint — with every ramp
    already applied by the caller. Without `start_steps` it is downscaled to
    latent resolution and used at every step. paste_alpha: (H, W) float
    [0, 1], the weight that blends the decode over the source; 0 keeps the
    source pixel exactly.
    """

    pixels: np.ndarray
    mask: np.ndarray
    paste_alpha: np.ndarray
    seed: int
    prompt: str
    schedule_kind: str
    steps: int
    negative: str = ""  # counted in token stats, never sampled (cfg 1)
    timestep_offset: int = 0
    slope: float = 1.0
    # Redraw start point: the schedule's first sigma (None or >= sigma_max =
    # full denoise); `steps` log-even steps run from it down to the floor.
    start_sigma: float | None = None
    preview_steps: frozenset[int] = frozenset()  # 1-based
    # Precomputed latent of `model_input(pixels, auto_color)` (encode skip).
    latent: mx.array | None = None
    control: ControlSpec | None = None  # optional ControlNet
    # The encoded prompt, when the caller has it already.
    conditioning: tuple[mx.array, mx.array] | None = None
    # Keep the source's light and colour (@doc docs/backend/auto-color.md).
    auto_color: bool = False
    # (H/8, W/8) int: when set, the sampler redraws each latent block from
    # this step on (0-based; `steps` or more = never) instead of by `mask`.
    start_steps: np.ndarray | None = None


def model_input(pixels: np.ndarray, auto_color: bool) -> np.ndarray:
    """The picture a redraw encodes: the extract, at full contrast with
    auto-color."""
    return Stretch.of(pixels).apply(pixels) if auto_color else pixels


@dataclass
class Txt2ImgResult:
    image: np.ndarray  # (H, W, 3) float [0, 1]
    token_counts: dict
    step_seconds: list[float] = field(default_factory=list)


@dataclass
class Img2ImgResult:
    image: np.ndarray  # (H, W, 3) float [0, 1]
    token_counts: dict
    preservation: dict[str, float]  # unmasked-region + repaint latent stats
    step_seconds: list[float] = field(default_factory=list)


@dataclass
class RenderHooks:
    """Optional callbacks fired inside the sampling loop."""

    on_progress: Callable[[int, int], None] | None = None  # (step, total_steps)
    # (image (H, W, 3) [0, 1], hidden by SFW screening)
    on_preview: Callable[[mx.array | np.ndarray, bool], None] | None = None
    cancel: Callable[[], bool] | None = None
    # SFW screening (@doc docs/backend/sfw-screening.md): at every step in
    # `screen_steps` (1-based) the decoded x0 goes through `screen`, which
    # returns the image to show and whether it was hidden (blurred) or raises
    # to end the job. Needs the previewer, whether or not the step is also previewed.
    screen: Callable[[int, np.ndarray], tuple[np.ndarray, bool]] | None = None
    screen_steps: frozenset[int] = frozenset()
    # Memory budget: called before each decode attempt, when the prompt's
    # encoders, the UNet and the ControlNet are no longer needed.
    before_decode: Callable[[], None] | None = None


def _step_hook(
    hooks: RenderHooks,
    previewer: TaesdPreviewer | None,
    preview_steps: frozenset[int],
    total_steps: int,
    stretch: Stretch | None = None,
) -> Callable[[int, mx.array], mx.array | None]:
    """The sampler's per-step callback: progress, screening, previews.

    The x0 decode is shared by the screen and the preview of the same step;
    a screen that raises stops the job before the step's preview is sent.
    Both see the picture without the model's contrast `stretch`.
    """

    def on_step(i: int, x0: mx.array) -> mx.array | None:
        step = i + 1
        if hooks.on_progress is not None:
            hooks.on_progress(step, total_steps)
        if previewer is None:
            return None
        preview = step in preview_steps
        screened = hooks.screen is not None and step in hooks.screen_steps
        if not (preview or screened):
            return None
        image: mx.array | np.ndarray = previewer.decode(x0)
        if stretch is not None:
            image = stretch.undo(np.asarray(image, dtype=np.float32))
        hidden = False
        if screened:
            assert hooks.screen is not None
            image, hidden = hooks.screen(step, np.asarray(image, dtype=np.float32))
        if preview:
            assert hooks.on_preview is not None
            hooks.on_preview(image, hidden)
        return None

    return on_step


def render_txt2img(
    bundle: SdxlBundle,
    request: Txt2ImgRequest,
    previewer: TaesdPreviewer | None = None,
    hooks: RenderHooks | None = None,
) -> Txt2ImgResult:
    """Run the full txt2img render over a loaded bundle."""
    # Sampling runs at the MLX defaults: a decode budget left over from any
    # previous job's final decode would throttle this loop at >=1MP
    # (pipeline.metal_budget).
    apply_sampling_budget()
    hooks = hooks or RenderHooks()
    sampler = LcmSampler(bundle, control=request.control)
    sigmas = sampler.schedule(
        request.schedule_kind, request.steps, request.timestep_offset, request.slope
    )
    _log_schedule("generate", sigmas, sampler.table)
    x = sampler.initial_latent((request.height // 8, request.width // 8), request.seed)
    mx.eval(x)

    # cfg 1: pos-only conditioning — the negative is counted, never sampled.
    conditioning, pooled = request.conditioning or text_conditioning(
        bundle, request.prompt
    )
    text_time = (pooled, mx.array([sdxl_time_ids(request.height, request.width)]))
    mx.eval(conditioning, pooled, text_time[1])

    step_times: list[float] = []

    on_step = _step_hook(hooks, previewer, request.preview_steps, request.steps)

    frames, _extras = sampler.sample(
        x,
        sigmas,
        conditioning,
        text_time,
        step_times=step_times,
        on_step=on_step if (hooks.on_progress or previewer) else None,
        cancel=hooks.cancel,
    )
    sampler.control = request.control = None  # the decode may release it
    image = decode_checked(bundle, frames[-1], hooks.before_decode)
    t1, t2 = count_prompt_tokens(bundle, request.prompt)
    n1, n2 = count_prompt_tokens(bundle, request.negative) if request.negative else (0, 0)
    return Txt2ImgResult(
        image=np.asarray(image),
        token_counts={
            "prompt": {"clip_l": t1, "clip_bigg": t2},
            "negative": {"clip_l": n1, "clip_bigg": n2},
        },
        step_seconds=step_times,
    )


def render_img2img(
    bundle: SdxlBundle,
    request: Img2ImgRequest,
    previewer: TaesdPreviewer | None = None,
    hooks: RenderHooks | None = None,
) -> Img2ImgResult:
    """Run a masked redraw render over a loaded bundle.

    The schedule starts at `start_sigma` (None or >= sigma_max = full
    denoise, where the init noise scales by sqrt(1 + sigma_max^2) like
    txt2img) and runs `steps` log-even steps down to the floor; and
    the seed noise tensor is drawn ONCE — it is the fixed noise the blend
    re-derives the unmasked region with at every step. The final blended x0
    keeps the unmasked region bitwise equal to the composite latent.
    """
    hooks = hooks or RenderHooks()
    # Sampling runs at the MLX defaults: a decode budget left over from any
    # previous job's final decode would throttle this loop at >=1MP
    # (pipeline.metal_budget).
    apply_sampling_budget()
    pixels = request.pixels
    height, width = pixels.shape[:2]
    latent_h, latent_w = height // 8, width // 8

    sampler = LcmSampler(bundle, control=request.control)
    sigmas = sampler.schedule(
        request.schedule_kind,
        request.steps,
        request.timestep_offset,
        request.slope,
        request.start_sigma,
    )
    _log_schedule("redraw", sigmas, sampler.table)

    stretch = Stretch.of(pixels) if request.auto_color else None
    shown = pixels if stretch is None else stretch.apply(pixels)
    # A request may carry a precomputed composite latent (cache hit on an
    # identical resubmit); it must equal encode_composite of the model input
    # bitwise — the caller is responsible for that keying.
    latent_orig = (
        request.latent if request.latent is not None else encode_composite(bundle, shown)
    )
    mx.eval(latent_orig)

    mx.random.seed(request.seed)
    noise = mx.random.normal((1, latent_h, latent_w, 4))

    # cfg 1: pos-only conditioning — the negative is counted, never sampled.
    conditioning, pooled = request.conditioning or text_conditioning(
        bundle, request.prompt
    )
    text_time = (pooled, mx.array([sdxl_time_ids(height, width)]))
    mx.eval(conditioning, pooled, text_time[1])

    total_steps = len(sigmas) - 1
    if request.start_steps is None:
        mask_latent = resize_bilinear(request.mask, latent_h, latent_w).astype(np.float32)
        denoise_masks = [mx.array(mask_latent)] * total_steps
    else:
        mask_latent = (request.start_steps < total_steps).astype(np.float32)
        denoise_masks = step_masks(request.start_steps, total_steps)

    step_times: list[float] = []

    on_step = _step_hook(hooks, previewer, request.preview_steps, total_steps, stretch)

    frames, _final = sample_inpaint(
        sampler,
        latent_orig,
        denoise_masks,
        sigmas,
        conditioning,
        text_time,
        noise,
        step_times=step_times,
        on_step=on_step if (hooks.on_progress or previewer) else None,
        cancel=hooks.cancel,
    )
    sampler.control = request.control = None  # the decode may release it
    image = np.asarray(
        decode_checked(bundle, frames[-1], hooks.before_decode), dtype=np.float32
    )
    if image.ndim == 4:  # the decoder returns a batch of one
        image = image[0]
    if stretch is not None:
        # Cancellation is checked before the step; the step itself is not
        # interruptible.
        if hooks.cancel is not None and hooks.cancel():
            raise CancelledGeneration("cancelled before auto-color")
        image = stretch.undo_redraw(auto_color(shown, image), pixels)
    a = request.paste_alpha.astype(np.float32)[..., None]
    image = (pixels * (1.0 - a) + image * a).astype(np.float32)
    t1, t2 = count_prompt_tokens(bundle, request.prompt)
    n1, n2 = count_prompt_tokens(bundle, request.negative) if request.negative else (0, 0)
    return Img2ImgResult(
        image=image,
        token_counts={
            "prompt": {"clip_l": t1, "clip_bigg": t2},
            "negative": {"clip_l": n1, "clip_bigg": n2},
        },
        preservation=preservation_report(frames[-1], latent_orig, mask_latent),
        step_seconds=step_times,
    )
