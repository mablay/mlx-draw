"""MLX Draw projects: write pictures as sprites of a file the app opens, and read a project's sprites back.

The tests open a written file with the app's own reader. @doc docs/project-file-format.md
"""

from __future__ import annotations

import io
import json
import math
import struct
import uuid
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops

FORMAT_VERSION = 5
Box = tuple[float, float, float, float]  # x, y, width, height on the canvas
BILINEAR, BICUBIC, LANCZOS = Image.Resampling.BILINEAR, Image.Resampling.BICUBIC, Image.Resampling.LANCZOS


@dataclass
class Sprite:
    """A picture and its place on the canvas. `provenance` is what the app shows and restores as its parameters."""

    image: Image.Image
    box: Box
    name: str | None = None
    provenance: dict[str, Any] | None = None


def view(
    sprites: Sequence[Sprite], box: Box, size: tuple[int, int], *,
    alphas: Sequence[float] | None = None, background: tuple[int, int, int] = (0, 0, 0), enlarge: Image.Resampling = BILINEAR,
) -> Image.Image:
    """The canvas inside `box`, later sprites on top. Bilinear enlarging is closest to what the app sends to the model."""
    k = size[0] / box[2]
    out = Image.new("RGBA", size, (*background, 255))
    for sprite, alpha in zip(sprites, alphas or [1.0] * len(sprites), strict=True):
        x, y, w, h = sprite.box
        left, top = (x - box[0]) * k, (y - box[1]) * k
        right, bottom = left + w * k, top + h * k
        # Whole target pixels only; the source box keeps the position between pixels.
        x0, y0 = max(0, math.ceil(left - 1e-6)), max(0, math.ceil(top - 1e-6))
        x1, y1 = min(size[0], math.floor(right + 1e-6)), min(size[1], math.floor(bottom + 1e-6))
        if alpha <= 0 or x1 <= x0 or y1 <= y0:
            continue
        sx, sy = sprite.image.width / (w * k), sprite.image.height / (h * k)
        source = (max(0.0, (x0 - left) * sx), max(0.0, (y0 - top) * sy),
                  min(sprite.image.width, (x1 - left) * sx), min(sprite.image.height, (y1 - top) * sy))
        part = sprite.image.convert("RGBA").resize(
            (x1 - x0, y1 - y0), LANCZOS if sx > 1 else enlarge, box=source, reducing_gap=3)
        if alpha < 1:
            part.putalpha(part.getchannel("A").point([int(v * alpha) for v in range(256)]))
        out.alpha_composite(part, (x0, y0))
    return out


def refine_provenance(prompt: str, seed: int, model: str, retain: float, steps: int) -> dict[str, Any]:
    """What the app records on a refined sprite, so that selecting it restores the panel."""
    return {"mode": "redraw", "variant": "refine", "prompt": prompt, "model": model, "seed": seed, "seedMode": "fixed",
            "parentSpriteId": None, "padding": 10, "retainPercent": retain, "effort": steps}


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return kind + struct.pack("<I", len(payload)) + payload + b"\0" * (len(payload) & 1)


def _chunks(data: bytes) -> Iterator[tuple[bytes, bytes]]:
    at = 12
    while at + 8 <= len(data):
        size = struct.unpack("<I", data[at + 4 : at + 8])[0]
        yield data[at : at + 4], data[at + 8 : at + 8 + size]
        at += 8 + size + (size & 1)


def _webp(image: Image.Image) -> bytes:
    """A lossless still WebP without colour profile or other extras."""
    out = io.BytesIO()
    image.convert("RGBA").save(out, "WEBP", lossless=True, exact=True, quality=80, icc_profile=b"", exif=b"", xmp=b"")
    return out.getvalue()


def write_project(path: Path, name: str, sprites: Sequence[Sprite]) -> None:
    """Save the sprites, the lowest first, as a project of that name."""
    if not sprites:
        raise ValueError("a project needs at least one sprite")
    x0, y0 = min(s.box[0] for s in sprites), min(s.box[1] for s in sprites)
    width = max(s.box[0] + s.box[2] for s in sprites) - x0
    height = max(s.box[1] + s.box[3] for s in sprites) - y0
    shrink = min(1.0, math.sqrt(1024 * 1024 / (width * height)))
    size = max(1, round(width * shrink)), max(1, round(height * shrink))
    cover = view(sprites, (x0, y0, width, height), size)
    records, rasters = [], b""
    for s in sprites:
        x, y, w, h = s.box
        records.append({
            "id": str(uuid.uuid4()), "name": s.name, "opacity": 1, "visible": True, "provenance": s.provenance,
            "transform": {"x": x, "y": y, "scaleX": w / s.image.width, "scaleY": h / s.image.height, "rotation": 0}})
        rasters += _chunk(b"CDPF", _webp(s.image)) + _chunk(b"CDPF", _webp(Image.new("RGBA", s.image.size, "white")))
    meta = {
        "id": str(uuid.uuid4()), "name": name, "sprites": records, "groups": [], "version": FORMAT_VERSION,
        "canvasSettings": {"panX": 0, "panY": 0, "zoom": 1, "snapEnabled": True,
                           "canvasWidth": max(1, round(width)), "canvasHeight": max(1, round(height))}}
    header = bytes([0x10, 0, 0, 0]) + b"".join(struct.pack("<I", n - 1)[:3] for n in size)
    frame = b"".join(_chunk(kind, data) for kind, data in _chunks(_webp(cover)) if kind in (b"ALPH", b"VP8 ", b"VP8L"))
    body = b"WEBP" + _chunk(b"VP8X", header) + frame + rasters
    body += _chunk(b"CDPJ", bytes([FORMAT_VERSION]) + json.dumps(meta).encode())
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)


def read_project(path: Path) -> list[Sprite]:
    """The visible sprites with their masks applied. Rotation, flipping and sprite effects are refused, not ignored."""
    chunks = list(_chunks(path.read_bytes()))
    rasters = [data for kind, data in chunks if kind == b"CDPF"]
    found = [data for kind, data in chunks if kind == b"CDPJ"]
    if not found:
        raise ValueError(f"{path} is not an MLX Draw project")
    meta = json.loads(found[0][1:])
    hidden = {i for group in meta.get("groups", []) if not group["visible"] for i in group["spriteIds"]}
    sprites = []
    for i, record in enumerate(meta["sprites"]):
        if not record["visible"] or record["id"] in hidden:
            continue
        t = record["transform"]
        if t["rotation"] or t["scaleX"] <= 0 or t["scaleY"] <= 0 or record.get("effects"):
            raise ValueError(f"sprite {record['name'] or i + 1!r} is rotated, flipped or has effects: flatten it in the app first")
        image, mask = (Image.open(io.BytesIO(r)).convert("RGBA") for r in rasters[2 * i : 2 * i + 2])
        alpha = ImageChops.multiply(image.getchannel("A"), mask.getchannel("A"))
        if record["opacity"] < 1:
            alpha = alpha.point([round(v * record["opacity"]) for v in range(256)])
        image.putalpha(alpha)
        box = (t["x"], t["y"], image.width * t["scaleX"], image.height * t["scaleY"])
        sprites.append(Sprite(image, box, record["name"], record["provenance"]))
    return sprites
