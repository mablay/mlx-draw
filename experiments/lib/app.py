"""The app's recipes as requests an experiment can change, and the loaded model that renders them.

A recipe gives exactly what the app would run, built by the app's own code. Change its fields to test an idea:

    request = refine(case, seed)
    request.start_steps = my_start_steps(case.mask)
"""

from __future__ import annotations

import hashlib
import io
from typing import Any

import mlx.core as mx
import numpy as np
from mlxdraw_backend.core import jobs
from mlxdraw_backend.core.jobs import TileControl
from mlxdraw_backend.core.prompt_cache import PromptCache
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.imaging.pixels import png_to_mask01, png_to_pixels01
from mlxdraw_backend.models.manager import ModelManager
from mlxdraw_backend.pipeline.bundle import text_conditioning
from mlxdraw_backend.pipeline.inpaint import encode_composite
from mlxdraw_backend.pipeline.lora import merge_lora_unet
from mlxdraw_backend.pipeline.render import (
    Img2ImgRequest,
    Txt2ImgRequest,
    model_input,
    render_img2img,
    render_txt2img,
)
from mlxdraw_backend.pipeline.replace import replace_request
from PIL import Image

from .areas import Case
from .web_code import call

MODEL = "kandoo-juggernaut-xl-ragnarok"
LORA = ("dmd2", 1.0)
Request = Img2ImgRequest | Txt2ImgRequest


def to_png(values: np.ndarray) -> bytes:
    """Pixels or a mask in [0, 1] as the 8-bit PNG the app uploads."""
    out = io.BytesIO()
    Image.fromarray((np.clip(values, 0, 1) * 255 + 0.5).astype(np.uint8)).save(out, "PNG")
    return out.getvalue()


_schedules: dict[tuple[float | None, int | None], dict[str, Any]] = {}


def _redraw_schedule(retain: float | None, effort: int | None) -> dict[str, Any]:
    key = (retain, effort)
    if key not in _schedules:
        _schedules[key] = call("schedule", retain=retain, effort=effort)
    return _schedules[key]


def job_params(case: Case, seed: int, variant: str, model: str = MODEL, *, retain: float | None = None,
               effort: int | None = None, auto_color: bool = False,
               controlnet: TileControl | None = None) -> jobs.GenerationParams:
    """The job the app submits for this case."""
    refines = variant == "refine"
    # Replace starts from full noise and runs the whole schedule.
    plan = _redraw_schedule(retain if refines else 0, effort)
    schedule = plan["schedule"]
    return jobs.GenerationParams(
        mode="redraw", model=model, prompt=case.prompt, negative="", seed=seed,
        schedule_kind=schedule["kind"], steps=schedule["steps"], timestep_offset=schedule["timestep_offset"],
        slope=schedule["slope"], lora_asset=LORA[0], lora_strength=LORA[1], width=None, height=None, feather=None,
        start_sigma=plan["startSigma"] if refines else None, preview_steps=(), auto_color=auto_color,
        mask_png=to_png(case.mask), variant=variant,
        strip_png=None if refines or case.strip is None else to_png(case.strip), controlnet=controlnet,
    )


def refine(case: Case, seed: int, *, retain: float | None = None, effort: int | None = None,
           auto_color: bool = False, controlnet: TileControl | None = None) -> Img2ImgRequest:
    """The app's Refine; `retain` and `effort` default to the panel's (70 %, automatic). `controlnet` holds the layout, for
    example `TileControl(strength=0.5, end_at=0.5)`; `App.render` adds its weights."""
    params = job_params(case, seed, "refine", retain=retain, effort=effort, auto_color=auto_color, controlnet=controlnet)
    return jobs._masked_request(params, to_png(case.pixels))


def replace(case: Case, seed: int, *, effort: int | None = None) -> Img2ImgRequest:
    """The app's Replace or Expand, which differ only in the case. `App.render` adds the ControlNet weights."""
    p = job_params(case, seed, "replace", effort=effort)
    assert p.mask_png is not None
    return replace_request(
        pixels=png_to_pixels01(to_png(case.pixels)), mask01=png_to_mask01(p.mask_png),
        strip01=None if p.strip_png is None else png_to_mask01(p.strip_png), controlnet=None, seed=seed,
        prompt=p.prompt, negative="", schedule_kind=p.schedule_kind, steps=p.steps,
        timestep_offset=p.timestep_offset, slope=p.slope, preview_steps=frozenset(),
    )


def generate(prompt: str, seed: int, width: int = 1024, height: int = 1024, *, effort: int | None = None) -> Txt2ImgRequest:
    """The app's text to image."""
    s = _redraw_schedule(0, effort)["schedule"]
    return Txt2ImgRequest(width=width, height=height, seed=seed, prompt=prompt, schedule_kind=s["kind"],
                          steps=s["steps"], timestep_offset=s["timestep_offset"], slope=s["slope"])


class App:
    """A checkpoint prepared as the app does it, loaded at the first render."""

    def __init__(self, model: str = MODEL):
        self.model = model
        self.manager = ModelManager(Settings.from_env())
        self._bundle: Any = None
        self._controlnet: Any = None
        self._prompts = PromptCache()
        self._latent: tuple[str, mx.array] | None = None

    @property
    def bundle(self) -> Any:
        if self._bundle is None:
            bundle = self.manager.get_bundle(self.model)
            merge_lora_unet(bundle.unet, self.manager.dmd2_lora_path(), strength=LORA[1])
            bundle.merged_lora = LORA
            jobs._ensure_fp16_vae(bundle, overflows=False)
            self._bundle = bundle
        return self._bundle

    def _encoded(self, pixels: np.ndarray) -> mx.array:
        """The picture's latent, kept while the picture stays the same."""
        key = hashlib.sha256(pixels.tobytes()).hexdigest()
        if self._latent is None or self._latent[0] != key:
            latent = encode_composite(self.bundle, pixels)
            mx.eval(latent)
            self._latent = (key, latent)
        return self._latent[1]

    def render(self, request: Request) -> np.ndarray:
        """The finished picture, (H, W, 3) floats in [0, 1]."""
        bundle = self.bundle
        if request.conditioning is None:
            request.conditioning = self._prompts.get_or_encode(
                self.model, request.prompt, lambda: text_conditioning(bundle, request.prompt))
        if request.control is not None and request.control.net is None:
            if self._controlnet is None:
                self._controlnet = jobs._load_cached_controlnet()
            request.control.net = self._controlnet
        if isinstance(request, Txt2ImgRequest):
            image = render_txt2img(bundle, request).image
            return image[0] if image.ndim == 4 else image
        if request.latent is None:
            request.latent = self._encoded(model_input(request.pixels, request.auto_color))
        return render_img2img(bundle, request).image
