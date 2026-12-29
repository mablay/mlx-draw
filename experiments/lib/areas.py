"""What a redraw sees: the crop, mask, strip and fill, built by the app's own code from a picture and an area.

Pictures are PIL images, masks (H, W) floats in [0, 1]. Bilinear resampling is closest to the browser's (about half a level).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from PIL import Image

from .web_code import call, files


@dataclass
class Case:
    """One input of an experiment, at render size."""

    name: str  # the scene in picture names, without hyphens
    pixels: np.ndarray  # (H, W, 3) floats in [0, 1]
    mask: np.ndarray  # the change mask
    prompt: str
    strip: np.ndarray | None = None  # Replace and Expand only
    source: Image.Image | None = None  # the whole picture the crop comes from
    crop: tuple[float, float, float, float] | None = None  # what the model sees, in source pixels


def render_size(width: float, height: float) -> tuple[int, int]:
    """The app's render size for a crop: about one megapixel on the 64 px grid."""
    size = call("sizes", width=width, height=height)
    return size["width"], size["height"]


def to_pixels(image: Image.Image) -> np.ndarray:
    return np.asarray(image.convert("RGB"), np.float32) / 255


def resized_mask(mask: np.ndarray, size: tuple[int, int], box: tuple[float, float, float, float]) -> np.ndarray:
    image = Image.fromarray((np.clip(mask, 0, 1) * 255 + 0.5).astype(np.uint8))
    return np.asarray(image.resize(size, Image.Resampling.BILINEAR, box=box), np.float32) / 255


def refine_case(
    name: str, picture: Image.Image, prompt: str, *,
    crop: tuple[int, int, int, int] | None = None, mask: np.ndarray | None = None, padding: float | None = None,
) -> Case:
    """Refine `crop` of the picture (all of it by default). `mask` has the picture's size (default: everything);
    `padding` is the fade at the crop's border in percent, by default the app's."""
    box = crop or (0, 0, *picture.size)
    width, height = size = render_size(box[2] - box[0], box[3] - box[1])
    user = np.ones((height, width), np.float32) if mask is None else resized_mask(mask, size, box)
    with files() as f:
        call("refineMask", user=f.write("user", user), width=width, height=height, padding=padding, maskOut=f.path("mask"))
        change = f.read("mask", np.float32, (height, width))
    pixels = to_pixels(picture.convert("RGB").crop(box).resize(size, Image.Resampling.BILINEAR))
    return Case(name, pixels, change, prompt, source=picture, crop=box)


def replace_case(name: str, picture: Image.Image, area: np.ndarray, prompt: str) -> Case:
    """Replace `area` (a mask at the picture's size): the app plans the crop, the margin and the strip."""
    w, h = picture.size
    if area.shape != (h, w):
        raise ValueError(f"the area is {area.shape[::-1]}, the picture {picture.size}")
    with files() as f:
        rgba = np.zeros((h, w, 4), np.uint8)
        rgba[..., 3] = np.clip(area, 0, 1) * 255 + 0.5
        plan = call("replaceCrop", area={"file": f.write("area", rgba), "width": w, "height": h})
        if not plan["ok"]:
            raise ValueError(f"the app refuses this area: {plan['reason']}")
        crop, m = plan["crop"], plan["crop"]["margins"]
        box = (-m["left"], -m["top"], w + m["right"], h + m["bottom"])
        width, height = size = crop["width"], crop["height"]
        longer = crop["selectionLonger"] * width / crop["localWidth"]
        call("replaceMask", user=f.write("user", resized_mask(area, size, box)), width=width, height=height,
             longer=longer, maskOut=f.path("mask"), stripOut=f.path("strip"))
        change, strip = (f.read(n, np.float32, (height, width)) for n in ("mask", "strip"))
    pixels = to_pixels(picture.convert("RGB").resize(size, Image.Resampling.BILINEAR, box=box))
    return Case(name, pixels, change, prompt, strip, picture, box)


def _on_canvas(picture: Image.Image, size: tuple[int, int], left: float, top: float, scale: float) -> np.ndarray:
    """The picture scaled onto a transparent canvas; `left` and `top` are its place in render pixels. A pixel the
    picture's edge crosses is as opaque as the share of it that is covered, as in the browser."""
    width, height = size
    border = math.ceil(4 / scale) + 4  # repeated edge pixels, so nothing transparent is mixed in at the edge
    source = np.pad(np.asarray(picture), ((border, border), (border, border), (0, 0)), mode="edge")
    right, bottom = left + picture.width * scale, top + picture.height * scale
    x0, y0 = max(0, math.floor(left + 1e-6)), max(0, math.floor(top + 1e-6))
    x1, y1 = min(width, math.ceil(right - 1e-6)), min(height, math.ceil(bottom - 1e-6))
    box = (
        (x0 - left) / scale + border, (y0 - top) / scale + border,
        (x1 - left) / scale + border, (y1 - top) / scale + border,
    )
    part = np.asarray(Image.fromarray(source).resize((x1 - x0, y1 - y0), Image.Resampling.BILINEAR, box=box)).copy()
    xs, ys = np.arange(x0, x1), np.arange(y0, y1)
    across = np.clip(np.minimum(xs + 1, right) - np.maximum(xs, left), 0, 1)
    down = np.clip(np.minimum(ys + 1, bottom) - np.maximum(ys, top), 0, 1)
    part[..., 3] = np.round(part[..., 3] * down[:, None] * across[None])
    canvas = np.zeros((height, width, 4), np.uint8)
    canvas[y0:y1, x0:x1] = part
    return canvas


def expand_case(
    name: str, picture: Image.Image, prompt: str, *, left: int = 0, top: int = 0, right: int = 0, bottom: int = 0
) -> Case:
    """Extend the picture by whole picture pixels per side (negative crops): the app plans the frame, hole, fill, strip."""
    picture = picture.convert("RGBA")
    w, h = picture.size
    extension = {"left": left, "top": top, "right": right, "bottom": bottom}
    result = call("expandPlan", width=w, height=h, extension=extension)
    if not result["ok"]:
        raise ValueError(f"the app refuses this frame: {result['reason']}")
    plan, m = result["plan"], result["plan"]["renderMargins"]
    width, height = size = plan["render"]["width"], plan["render"]["height"]
    kx, ky = width / (w + m["left"] + m["right"]), height / (h + m["top"] + m["bottom"])
    edges = (m["left"] * kx, m["top"] * ky, (m["left"] + w) * kx, (m["top"] + h) * ky)
    outer = (*(math.floor(v + 1e-6) for v in edges[:2]), *(math.ceil(v - 1e-6) for v in edges[2:]))
    corners = ("x0", "y0", "x1", "y1")
    with files() as f:
        canvas = f.write("canvas", _on_canvas(picture, size, edges[0], edges[1], plan["scale"]))
        built = call("expandMask", canvas={"file": canvas, "width": width, "height": height},
                     rect=dict(zip(corners, edges)), outer=dict(zip(corners, outer)),
                     maskOut=f.path("mask"), stripOut=f.path("strip"), fillOut=f.path("fill"))
        if not built["ok"]:
            raise ValueError(f"the app refuses this frame: {built['reason']}")
        change, strip = (f.read(n, np.float32, (height, width)) for n in ("mask", "strip"))
        filled = f.read("fill", np.uint8, (height, width, 4))
    box = (-m["left"], -m["top"], w + m["right"], h + m["bottom"])
    return Case(name, filled[..., :3].astype(np.float32) / 255, change, prompt, strip, picture, box)
