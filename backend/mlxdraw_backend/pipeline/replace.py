"""Replace: draw the change mask's area anew, with the scene around it as context
(@doc docs/backend/replace.md).

The fixed recipe, against the Refine redraw that keeps and improves content:

- the uploaded change mask is read as is: every pixel above 0 is the hole,
  and the mask value is the paste weight (1 = the new pixel replaces the old
  one, values between fade into the source, 0 keeps it);
- the union ControlNet's repaint slot sees the extract with the hole black, at
  REPAINT_SCALE for the whole run;
- sampling starts from full noise (Retain 0) with the hole as a solid latent
  mask, auto-colour off;
- the decode is blended over the source by the paste weight;
- an optional strip image marks kept picture beside the hole that joins the
  redraw late and fades into the source, so the edge of the hole leaves no
  seam (@doc docs/backend/replace.md#the-strip).

The frontend builds the mask (the selection, the margin around it and the
fade across that margin) and the strip, and chooses the extract; the backend renders
whatever it receives. A soft sampling mask would leave new content half
transparent, so softness enters only through the paste weight.
"""

from __future__ import annotations

import math
from typing import Any

import mlx.core as mx
import numpy as np

from .controlnet import CONTROL_TYPE_REPAINT, ControlSpec
from .render import Img2ImgRequest

REPAINT_SCALE = 0.5

# The strip's equal bands, from the hole outward, each start at one of these
# steps of a STRIP_REFERENCE_STEPS-step run; other step counts use the steps
# at the nearest noise level.
STRIP_REFERENCE_STEPS = 8
STRIP_START_STEPS = (2, 3, 4, 5, 6)
# The sampler's block, in pixels.
BLOCK = 8


class EmptySelectionError(ValueError):
    """The change mask selects nothing, so there is no hole to draw."""


def hole_and_alpha(mask01: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The hole (float 0/1) and the paste weight, both (H, W) float32.

    mask01: the uploaded change mask in [0, 1].
    """
    hole = mask01 > 0
    if not hole.any():
        raise EmptySelectionError("the change mask selects nothing")
    return hole.astype(np.float32), np.clip(mask01, 0.0, 1.0).astype(np.float32)


def strip_band_steps(steps: int) -> list[int]:
    """The start step of each strip band in a run of `steps` steps.

    The schedule is even in log noise, so a step's noise level is its place
    in the run: each band takes the step nearest to its reference step's
    place. Never step 0 (that would draw the strip from nothing); a one-step
    run has no later step, so its strip is never redrawn.
    """
    if steps == 1:
        return [1] * len(STRIP_START_STEPS)
    scale = (steps - 1) / (STRIP_REFERENCE_STEPS - 1)
    return [max(1, math.floor(k * scale + 0.5)) for k in STRIP_START_STEPS]


def _block_max(values: np.ndarray) -> np.ndarray:
    """The largest value in each sampler block, (H/8, W/8)."""
    h, w = values.shape
    return values.reshape(h // BLOCK, BLOCK, w // BLOCK, BLOCK).max(axis=(1, 3))


def strip_start_steps(hole: np.ndarray, strip01: np.ndarray, steps: int) -> np.ndarray:
    """The step from which each latent block is redrawn, (H/8, W/8) int.

    strip01 is 1 in the hole where the strip starts and falls evenly to 0 at
    the strip's far end. A block the hole touches starts at 0, a strip block by its brightest
    pixel; every other block gets `steps`, which is never reached.
    """
    bands = strip_band_steps(steps)
    nearest = _block_max(strip01)
    band = np.minimum((1.0 - nearest) * len(bands), len(bands) - 1).astype(int)
    start = np.where(nearest > 0, np.array(bands)[band], steps)
    return np.where(_block_max(hole) > 0, 0, start)


def strip_paste_weight(alpha: np.ndarray, strip01: np.ndarray) -> np.ndarray:
    """The paste weight with the strip: full over its nearer half, fading to
    0 over the farther half, never below the change mask's own weight. The
    strip is 1 in the hole beside it, so the mask's fade does not show there."""
    return np.maximum(alpha, np.clip(2.0 * strip01, 0.0, 1.0)).astype(np.float32)


def repaint_condition(pixels: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """The repaint slot's image: the extract with the hole black, (1, H, W, 3)."""
    return np.where(hole[..., None] > 0, 0.0, pixels).astype(np.float32)[None]


def replace_request(
    *,
    pixels: np.ndarray,
    mask01: np.ndarray,
    strip01: np.ndarray | None = None,
    controlnet: Any,
    seed: int,
    prompt: str,
    negative: str,
    schedule_kind: str,
    steps: int,
    timestep_offset: int,
    slope: float,
    preview_steps: frozenset[int],
) -> Img2ImgRequest:
    """The render request for a Replace job (full noise, no start sigma)."""
    hole, alpha = hole_and_alpha(mask01)
    start_steps = None
    if strip01 is not None:
        start_steps = strip_start_steps(hole, strip01, steps)
        alpha = strip_paste_weight(alpha, strip01)
    control = ControlSpec(
        net=controlnet,
        conditions=[mx.array(repaint_condition(pixels, hole))],
        control_types=[CONTROL_TYPE_REPAINT],
        scale=REPAINT_SCALE,
    )
    return Img2ImgRequest(
        pixels=pixels,
        mask=hole,
        seed=seed,
        prompt=prompt,
        schedule_kind=schedule_kind,
        steps=steps,
        negative=negative,
        timestep_offset=timestep_offset,
        slope=slope,
        start_sigma=None,
        preview_steps=preview_steps,
        auto_color=False,
        control=control,
        paste_alpha=alpha,
        start_steps=start_steps,
    )
