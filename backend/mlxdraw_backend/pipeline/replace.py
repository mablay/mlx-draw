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
- the decode is blended over the source by the paste weight.

The frontend builds the mask (the selection, the margin around it and the
fade across that margin) and chooses the extract; the backend renders
whatever it receives. A soft sampling mask would leave new content half
transparent, so softness enters only through the paste weight.
"""

from __future__ import annotations

from typing import Any

import mlx.core as mx
import numpy as np

from .controlnet import CONTROL_TYPE_REPAINT, ControlSpec
from .render import Img2ImgRequest

REPAINT_SCALE = 0.5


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


def repaint_condition(pixels: np.ndarray, hole: np.ndarray) -> np.ndarray:
    """The repaint slot's image: the extract with the hole black, (1, H, W, 3)."""
    return np.where(hole[..., None] > 0, 0.0, pixels).astype(np.float32)[None]


def replace_request(
    *,
    pixels: np.ndarray,
    mask01: np.ndarray,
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
    )
