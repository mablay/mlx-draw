"""Films a zoom through a project's sprites for the web: H.264, which every browser plays.

    film(chain.sprites(), OUT / "zoom.mp4", poster=OUT / "poster.png")
    film(read_project(Path("zoomed-by-hand.webp")), OUT / "zoom.mp4")

The camera dives from the lowest sprite to the topmost, which fade in inside the app's selection frame, and flies back through
the same views, so the film loops. Order the sprites from the widest to the closest view. Needs ffmpeg with libx264, and libvmaf for the quality.
"""

from __future__ import annotations

import json
import math
import subprocess
import tempfile
from collections import deque
from collections.abc import Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

from .project import BICUBIC, Sprite, view
from .sheets import font

FPS = 30
BACKGROUND, BLUE = (23, 24, 27), (61, 108, 245)
THREADS = 8


@dataclass(frozen=True)
class Camera:
    """Centre and width of what is visible, on the canvas."""

    x: float
    y: float
    width: float


@dataclass(frozen=True)
class Frame:
    camera: Camera
    alphas: tuple[float, ...]
    outlined: int = 0
    outline: float = 0.0


@dataclass(frozen=True)
class Report:
    seconds: float
    zoom: float
    megabytes: float
    vmaf: float | None  # 0-100 against the uncompressed film; from about 93 on hard to tell apart
    vmaf_worst: float | None  # the 5 % worst frames are below this


def without_rim(sprite: Sprite) -> Sprite:
    """Without an empty margin and with a soft edge: a sprite's outermost pixels can be lighter than its picture."""
    solid = sprite.image.convert("RGBA").getchannel("A").point([0] * 250 + [255] * 6)
    box = solid.getbbox()
    if box is None or box == (0, 0, *sprite.image.size):
        return sprite
    image = sprite.image.crop(box)
    fade = Image.new("L", image.size, 0)
    fade.paste(255, (6, 6, image.width - 6, image.height - 6))
    image.putalpha(ImageChops.multiply(image.getchannel("A"), fade.filter(ImageFilter.GaussianBlur(2.5))))
    x, y, w, h = sprite.box
    sx, sy = w / sprite.image.width, h / sprite.image.height
    return Sprite(image, (x + box[0] * sx, y + box[1] * sy, image.width * sx, image.height * sy), sprite.name)


def _ease(t: float) -> float:
    return t * t * t * (t * (6 * t - 15) + 10)


def _between(a: Camera, b: Camera, t: float) -> Camera:
    """Zooms at a steady rate and keeps one point of the picture in place."""
    if abs(a.width / b.width - 1) < 1e-3:
        return Camera(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, b.width)
    width = a.width * (b.width / a.width) ** t
    k = (width - b.width) / (a.width - b.width)
    return Camera(b.x + (a.x - b.x) * k, b.y + (a.y - b.y) * k, width)


def _along(views: Sequence[Camera], count: int) -> list[Camera]:
    """Flies through all views at a steady rate, so what they frame stays in sight; `count` cameras without the first view."""
    lengths = [max(abs(math.log(b.width / a.width)), math.hypot(b.x - a.x, b.y - a.y) / max(a.width, b.width))
               for a, b in pairwise(views)]
    out, leg, before = [], 0, 0.0
    for i in range(1, count + 1):
        done = sum(lengths) * i / count
        while leg < len(lengths) - 1 and done > before + lengths[leg]:
            before += lengths[leg]
            leg += 1
        out.append(_between(views[leg], views[leg + 1], min(1.0, (done - before) / (lengths[leg] or 1.0))))
    return out


def _smooth(path: list[Camera], sigma: float = 8) -> list[Camera]:
    """Rounds off the corners of the path; standing still stays still."""
    reach = round(3 * sigma)
    kernel = [math.exp(-0.5 * (i / sigma) ** 2) for i in range(-reach, reach + 1)]
    total, out = sum(kernel), []
    for at, here in enumerate(path):
        near = [path[min(len(path) - 1, max(0, at + i))] for i in range(-reach, reach + 1)]
        # Distances from the current camera keep the precision at a deep zoom.
        dx, dy, dw = (sum(k * d for k, d in zip(kernel, part, strict=True)) / total for part in (
            [c.x - here.x for c in near], [c.y - here.y for c in near], [math.log(c.width / here.width) for c in near]))
        out.append(Camera(here.x + dx, here.y + dy, here.width * math.exp(dw)))
    return out


def plan(sprites: Sequence[Sprite], size: tuple[int, int], shown: int, focus: tuple[float, float]) -> list[Frame]:
    """The camera stops at the first and last three sprites and refines the others while it passes them."""
    aspect = size[0] / size[1]
    bx, by, bw, bh = sprites[0].box
    full = Camera(bx + bw / 2, by + bh / 2, min(bw, bh * aspect))

    def at(sprite: Sprite, point: tuple[float, float], width: float) -> Camera:
        """Centred on a point of the sprite, but never beyond the widest picture."""
        x, y, w, h = sprite.box
        width = min(width, full.width)
        half_w, half_h = width / 2, width / aspect / 2
        return Camera(min(max(x + w * point[0], bx + half_w), bx + bw - half_w),
                      min(max(y + h * point[1], by + half_h), by + bh - half_h), width)

    path: list[Camera] = []
    fades: list[tuple[int, int]] = []  # first and last frame in which a sprite appears

    def hold(camera: Camera, seconds: float) -> None:
        path.extend([camera] * round(seconds * FPS))

    def move(a: Camera, b: Camera, seconds: float) -> None:
        count = round(seconds * FPS)
        path.extend(_between(a, b, i / count) for i in range(1, count + 1))

    stages, here, views = sprites[shown:], full, [full]
    hold(full, 1.0)
    for number, sprite in enumerate(stages, 1):
        there = at(sprite, (0.5, 0.5), max(sprite.box[2], sprite.box[3] * aspect) * 1.12)
        if 3 < number <= len(stages) - 3:
            start = len(path)
            move(here, there, 0.75)
            fades.append((start + 7, len(path)))
        else:
            move(here, there, 1.1)
            hold(there, 0.1)
            start = len(path)
            hold(there, 0.6)
            fades.append((start, len(path)))
            hold(there, 0.4)
        here = there
        views.append(there)
    last = sprites[-1]
    end = at(last, focus, min(last.box[2], last.box[3] * aspect) * 0.8)
    move(here, end, 0.9)
    hold(end, 1.6)
    path.extend(_along([end, *reversed(views)], round(max(3.0, 1.4 * math.log(full.width / end.width)) * FPS)))
    hold(full, 1.2)

    frames = []
    for i, camera in enumerate(_smooth(path)):
        alphas, outlined, outline = [1.0] * shown, 0, 0.0
        for index, (start, stop) in enumerate(fades, shown):
            alphas.append(_ease(min(1.0, max(0.0, (i - start) / (stop - start)))))
            strength = min((i - start + 6) / 5, (stop + 5 - i) / 5, 1.0)
            if strength > outline:
                outlined, outline = index, strength
        frames.append(Frame(camera, tuple(alphas), outlined, outline))
    fade = round(0.5 * FPS)
    frames += [Frame(full, (*[1.0] * shown, *[1 - i / fade] * len(stages))) for i in range(1, fade + 1)]
    return frames


def _draw_frame(image: Image.Image, sprite: Sprite, camera: Camera, alpha: float) -> None:
    """The app's selection frame, drawn at double size for smooth edges."""
    width, height = image.size
    overlay = Image.new("RGBA", (width * 2, height * 2), (0, 0, 0, 0))
    pen = ImageDraw.Draw(overlay)
    x, y, w, h = sprite.box
    k = width / camera.width * 2
    x0, y0 = (x - camera.x) * k + width, (y - camera.y) * k + height
    x1, y1 = x0 + w * k, y0 + h * k
    opacity = int(255 * alpha)
    pen.rectangle((x0 - 3, y0 - 3, x1 + 3, y1 + 3), outline=(*BLUE, opacity), width=6)
    for px in (x0, x1):
        for py in (y0, y1):
            box = (px - 11, py - 11, px + 11, py + 11)
            pen.rectangle(box, fill=(255, 255, 255, opacity), outline=(*BLUE, opacity), width=3)
    image.alpha_composite(overlay.resize(image.size, Image.Resampling.LANCZOS))


def _draw_counter(image: Image.Image, zoom: float) -> None:
    text = "1" if zoom < 1.05 else f"{zoom:.1f}" if zoom < 9.95 else f"{zoom:.0f}"
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    pen, bottom = ImageDraw.Draw(overlay), image.height
    pen.rounded_rectangle((24, bottom - 78, 150, bottom - 24), 12, fill=(0, 0, 0, 165))
    pen.text((87, bottom - 51), f"{text}×", font=font(30), fill="white", anchor="mm")
    image.alpha_composite(overlay)


def draw(sprites: Sequence[Sprite], frame: Frame, size: tuple[int, int], full_width: float) -> Image.Image:
    camera = frame.camera
    height = camera.width * size[1] / size[0]
    box = (camera.x - camera.width / 2, camera.y - height / 2, camera.width, height)
    image = view(sprites, box, size, alphas=frame.alphas, background=BACKGROUND, enlarge=BICUBIC)
    if frame.outline > 0:
        _draw_frame(image, sprites[frame.outlined], camera, frame.outline)
    _draw_counter(image, full_width / camera.width)
    return image.convert("RGB")


def _drawn(sprites: Sequence[Sprite], frames: Sequence[Frame], size: tuple[int, int]) -> Iterator[bytes]:
    """The frames in order, drawn by several threads with only a few waiting in memory."""
    full_width = frames[0].camera.width
    waiting: deque[Future[bytes]] = deque()
    with ThreadPoolExecutor(THREADS) as pool:
        for frame in frames:
            waiting.append(pool.submit(lambda f=frame: draw(sprites, f, size, full_width).tobytes()))
            if len(waiting) > 4 * THREADS:
                yield waiting.popleft().result()
        while waiting:
            yield waiting.popleft().result()


def _ffmpeg(*arguments: str) -> list[str]:
    return ["ffmpeg", "-y", "-v", "error", *arguments]


# Without these tags browsers guess the colours, and guess wrong for some sizes.
TO_BT709 = "scale=out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd,format=yuv420p"
TAGS = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"]


def _encode(master: Path, out: Path, crf: int) -> None:
    """Few complete pictures (-g), since nobody jumps around in a loop; level 4.1 and 5 references suit older decoders."""
    subprocess.run(_ffmpeg(
        "-i", str(master), "-vf", TO_BT709, *TAGS, "-c:v", "libx264", "-preset", "veryslow", "-crf", str(crf), "-refs", "5",
        "-level", "4.1", "-g", "600", "-bf", "5", "-x264-params", "rc-lookahead=100", "-an", "-movflags", "+faststart", str(out),
    ), check=True)


def _quality(master: Path, out: Path, log: Path) -> tuple[float, float]:
    compare = f"[0:v]format=yuv420p[a];[1:v]{TO_BT709}[b];[a][b]libvmaf=n_threads={THREADS}:log_fmt=json:log_path={log}"
    subprocess.run(_ffmpeg("-i", str(out), "-i", str(master), "-lavfi", compare, "-f", "null", "-"), check=True)
    scores = sorted(f["metrics"]["vmaf"] for f in json.loads(log.read_text())["frames"])
    return sum(scores) / len(scores), scores[len(scores) // 20]


def film(
    sprites: Sequence[Sprite], out: Path, *, poster: Path | None = None, shown: int = 1, focus: tuple[float, float] = (0.5, 0.5),
    size: tuple[int, int] = (1200, 800), crf: int = 27, measure: bool = True,
) -> Report:
    """`shown` sprites are visible from the start. `focus` is the point of the last sprite where the zoom ends. A higher `crf`
    makes a smaller file. `measure` compares the result with the uncompressed film."""
    if not 0 < shown < len(sprites):
        raise ValueError(f"shown must be between 1 and {len(sprites) - 1}")
    sprites = [*sprites[:shown], *map(without_rim, sprites[shown:])]
    sprites = [Sprite(s.image.convert("RGBA"), s.box, s.name) for s in sprites]
    frames = plan(sprites, size, shown, focus)
    full_width = frames[0].camera.width
    if poster:
        draw(sprites, frames[0], size, full_width).save(poster)
    with tempfile.TemporaryDirectory() as folder:
        master = Path(folder) / "master.mp4"  # Matroska rounds the times, which would compare wrong frames
        encoder = subprocess.Popen(_ffmpeg(
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{size[0]}x{size[1]}", "-r", str(FPS), "-i", "-",
            "-c:v", "libx264rgb", "-preset", "ultrafast", "-qp", "0", str(master)), stdin=subprocess.PIPE)
        assert encoder.stdin is not None
        for pixels in _drawn(sprites, frames, size):
            encoder.stdin.write(pixels)
        encoder.stdin.close()
        if encoder.wait():
            raise RuntimeError("ffmpeg could not write the uncompressed film")
        _encode(master, out, crf)
        vmaf, worst = _quality(master, out, Path(folder) / "vmaf.json") if measure else (None, None)
    zoom = full_width / min(f.camera.width for f in frames)
    return Report(len(frames) / FPS, zoom, out.stat().st_size / 1e6, vmaf, worst)
