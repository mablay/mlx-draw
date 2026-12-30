"""Renders a Refine, one with the ControlNet, a Replace and an Expand through the app's own job and through this library; both
must be identical.

    uv run --directory backend python ../experiments/lib/check_against_app.py

Needs the installed checkpoint and the ControlNet, and takes about a minute. Run it after a change to the backend's jobs or
render code, or to `app.py`.
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

EXPERIMENTS = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(EXPERIMENTS), str(EXPERIMENTS.parent / "backend")]

import mlx.core as mx
import numpy as np
from mlxdraw_backend.core.jobs import GenerationParams, JobManager
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.imaging.pixels import pixels01_to_png, png_to_pixels01
from mlxdraw_backend.models.manager import ModelManager
from PIL import Image, ImageDraw

from lib.app import App, TileControl, job_params, refine, replace, to_png
from lib.areas import Case, expand_case, refine_case, replace_case

SEED = 101


def test_picture() -> Image.Image:
    """A simple landscape, so the check needs no picture from an experiment."""
    rows = np.linspace(0, 1, 640)[:, None, None]
    sky = (1 - rows) * np.array([90, 140, 210]) + rows * np.array([240, 200, 160])
    image = Image.fromarray(np.broadcast_to(sky, (640, 960, 3)).astype(np.uint8))
    draw = ImageDraw.Draw(image)
    draw.polygon([(0, 640), (0, 430), (260, 300), (520, 460), (760, 340), (960, 470), (960, 640)], fill=(60, 95, 70))
    draw.ellipse((640, 90, 760, 210), fill=(255, 235, 170))
    return image


def through_job(manager: JobManager, params: GenerationParams, case: Case) -> np.ndarray:
    job = manager.submit(params, to_png(case.pixels))
    while True:
        kind, payload = job.events.get(timeout=300)
        if kind == "bytes" and payload[:1] == b"\x01":
            return png_to_pixels01(payload[1:])
        if kind == "text" and payload["type"] in ("error", "blocked", "cancelled"):
            raise RuntimeError(payload)


def main() -> int:
    picture = test_picture()
    area = np.zeros((640, 960), np.float32)
    area[60:240, 610:790] = 1
    prompt = "photo of green hills under a soft evening sky, warm sun low above the ridge"
    whole = refine_case("refine", picture, prompt)
    tile = {"retain": 0, "effort": 8, "auto_color": True, "controlnet": TileControl(strength=0.5, end_at=0.5)}
    checks = [
        ("refine", whole, "refine", refine, {}),
        ("refine with ControlNet", whole, "refine", refine, tile),
        ("replace", replace_case("replace", picture, area, prompt), "replace", replace, {}),
        ("expand", expand_case("expand", picture, prompt, right=320), "replace", replace, {}),
    ]
    app = App()
    ours = {name: png_to_pixels01(pixels01_to_png(app.render(recipe(case, SEED, **settings)))) for name, case, _, recipe, settings in checks}
    del app  # the job runs in its own thread and cannot use a model loaded in this one
    mx.clear_cache()
    manager = JobManager(ModelManager(Settings.from_env()))
    failed = False
    for name, case, variant, _, settings in checks:
        began = time.time()
        theirs = through_job(manager, job_params(case, SEED, variant, **settings), case)
        difference = float(np.abs(theirs - ours[name]).max() * 255)
        failed |= difference > 0
        print(f"{name}: largest difference {difference:.0f} levels ({time.time() - began:.1f}s in the app's job)", flush=True)
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
