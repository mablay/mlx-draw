"""Comparison sheets: one row per case and seed, with what the model saw, the mask, every variant and the full prompt."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

from .areas import Case
from .naming import FLAT, picture_path

GAP, TITLE = 12, 36
YELLOW, PINK, GREEN = (255, 220, 0), (255, 0, 200), (0, 230, 0)
Zoom = tuple[float, float, float]  # x, y and width, as shares of the picture; the height is 3/4 of the width


@dataclass
class Row:
    """`context` is what the model saw of the whole picture; None only for text to image."""

    pictures: Mapping[str, Image.Image]
    prompt: str
    context: Image.Image | None
    label: str = ""
    zoom: Zoom | None = None
    extra: Mapping[str, Image.Image] = field(default_factory=dict)  # shown before the pictures, without a zoom


def font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    try:
        return ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", size)
    except OSError:
        return ImageFont.load_default(size)


def context_picture(case: Case) -> Image.Image:
    """The whole source, dimmed outside the crop the model saw; new area beyond the source is grey."""
    if case.source is None or case.crop is None:
        return Image.fromarray((case.pixels * 255 + 0.5).astype(np.uint8))
    w, h = case.source.size
    x0, y0, x1, y1 = case.crop
    ox, oy = min(0, x0), min(0, y0)
    canvas = Image.new("RGB", (round(max(w, x1) - ox), round(max(h, y1) - oy)), (128, 128, 128))
    source = case.source.convert("RGBA")
    canvas.paste(source, (round(-ox), round(-oy)), source)
    box = (round(x0 - ox), round(y0 - oy), round(x1 - ox), round(y1 - oy))
    dimmed = canvas.point(lambda v: v * 0.35)
    dimmed.paste(canvas.crop(box), box[:2])
    line = max(3, round(max(canvas.size) / 200))
    ImageDraw.Draw(dimmed).rectangle((box[0], box[1], box[2] - 1, box[3] - 1), outline=YELLOW, width=line)
    return dimmed


def outlined(case: Case) -> Image.Image:
    """The render input with the mask's edges: pink where it is fully set, green where it (or the strip) ends."""
    out = (case.pixels * 255 + 0.5).astype(np.uint8)
    reach = case.mask if case.strip is None else np.maximum(case.mask, case.strip)
    for area, colour in ((reach > 0, GREEN), (case.mask > 0.99, PINK)):
        out[area & ~ndimage.binary_erosion(area, iterations=3, border_value=1)] = colour
    return Image.fromarray(out)


def _wrapped(draw: ImageDraw.ImageDraw, text: str, width: int, face: ImageFont.FreeTypeFont | ImageFont.ImageFont) -> str:
    lines = [""]
    for word in text.split():
        longer = f"{lines[-1]} {word}".strip()
        if lines[-1] and draw.textlength(longer, font=face) > width:
            lines.append(word)
        else:
            lines[-1] = longer
    return "\n".join(lines)


def _zoom_box(zoom: Zoom, size: tuple[int, int]) -> tuple[int, int, int, int]:
    w, h = size
    zw = round(zoom[2] * w)
    zh = min(h, round(zw * 0.75))
    x, y = min(round(zoom[0] * w), w - zw), min(round(zoom[1] * h), h - zh)
    return x, y, x + zw, y + zh


def sheet(path: Path, rows: Sequence[Row], column: int = 420) -> None:
    """Write the sheet; `column` is the width of every picture on it."""
    small, large = font(18), font(22)
    parts: list[Image.Image] = []
    for row in rows:
        shown = [("context", row.context, False)] if row.context is not None else []
        shown += [(k, v, False) for k, v in row.extra.items()] + [(k, v, True) for k, v in row.pictures.items()]
        width = GAP + len(shown) * (column + GAP)
        measure = ImageDraw.Draw(Image.new("RGB", (1, 1)))
        note = _wrapped(measure, f"{row.label}  Prompt: {row.prompt}".strip(), width - 2 * GAP, small)
        tall = max(round(column * image.height / image.width) for _, image, _ in shown)
        zoomed = round(column * 0.75) + GAP if row.zoom else 0
        part = Image.new("RGB", (width, TITLE + tall + zoomed + GAP + 24 * (note.count("\n") + 1) + 2 * GAP), "white")
        draw = ImageDraw.Draw(part)
        for i, (title, image, compared) in enumerate(shown):
            x, image = GAP + i * (column + GAP), image.convert("RGB")
            draw.text((x, 6), title, fill="black", font=large)
            if row.zoom and compared:
                box = _zoom_box(row.zoom, image.size)
                closer = image.crop(box).resize((column, round(column * 0.75)), Image.Resampling.LANCZOS)
                part.paste(closer, (x, TITLE + tall + GAP))
                ImageDraw.Draw(image).rectangle(box, outline=YELLOW, width=4)
            size = (column, round(column * image.height / image.width))
            part.paste(image.resize(size, Image.Resampling.LANCZOS), (x, TITLE))
        draw.multiline_text((GAP, TITLE + tall + zoomed + GAP), note, fill=(60, 60, 60), font=small, spacing=5)
        parts.append(part)
    out = Image.new("RGB", (max(p.width for p in parts), sum(p.height for p in parts)), "white")
    y = 0
    for part in parts:
        out.paste(part, (0, y))
        y += part.height
    out.save(path)


def results_sheet(
    path: Path, out: Path, cases: Sequence[Case], variants: Sequence[str], seeds: Sequence[int], *,
    layout: str = FLAT, zoom: Mapping[str, Zoom] | None = None, titles: Mapping[str, str] | None = None,
) -> None:
    """The sheet of a `runner.run` folder; combinations that were not rendered are left out."""
    rows = []
    for case in cases:
        for seed in seeds:
            found = {v: picture_path(out, case.name, seed, v, layout) for v in variants}
            pictures = {(titles or {}).get(v, v): Image.open(p) for v, p in found.items() if p.exists()}
            if pictures:
                source = Image.fromarray((case.pixels * 255 + 0.5).astype(np.uint8))
                rows.append(Row({"source": source, **pictures}, case.prompt, context_picture(case),
                                f"{case.name}, seed {seed}.", (zoom or {}).get(case.name),
                                {"mask (pink full, green end)": outlined(case)}))
    if not rows:
        raise FileNotFoundError(f"nothing rendered yet under {out}")
    sheet(path, rows)
