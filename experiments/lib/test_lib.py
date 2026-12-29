"""Fast checks without a model:

    uv run --directory backend pytest ../experiments/lib
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

EXPERIMENTS = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(EXPERIMENTS), str(EXPERIMENTS.parent / "backend")]

import numpy as np
import pytest
from mlxdraw_backend.pipeline.render import Img2ImgRequest
from PIL import Image

from lib.app import App, generate, refine, replace
from lib.areas import Case, expand_case, refine_case, replace_case
from lib.film import film, plan
from lib.naming import BY_SCENE, picture_path
from lib.project import Sprite, read_project, view, write_project
from lib.runner import SettingsChanged, run
from lib.sheets import context_picture, results_sheet
from lib.web_code import call
from lib.zoom import Step, ZoomChain

PICTURE = Image.fromarray((np.random.default_rng(1).random((300, 400, 3)) * 255).astype(np.uint8))


def area() -> np.ndarray:
    mask = np.zeros((300, 400), np.float32)
    mask[120:180, 150:220] = 1
    return mask


class NoModel(App):
    """Returns the request's own pixels and counts the renders."""

    def __init__(self) -> None:
        self.model, self.renders = "none", 0

    def render(self, request) -> np.ndarray:
        self.renders += 1
        assert isinstance(request, Img2ImgRequest)
        return request.pixels


def test_refine_uses_the_panels_defaults():
    request = refine(refine_case("a", PICTURE, "hills"), 7)
    assert (request.steps, request.timestep_offset, request.schedule_kind) == (4, 20, "exponential")
    assert request.start_sigma == pytest.approx(1.0202, abs=1e-4)
    assert request.mask[0, 0] < 0.01 and request.mask[request.mask.shape[0] // 2, request.mask.shape[1] // 2] == 1


def test_replace_draws_the_area_anew_with_a_strip_around_it():
    case = replace_case("a", PICTURE, area(), "hills")
    request = replace(case, 7)
    assert request.steps == 8 and request.start_sigma is None
    assert request.start_steps is not None and set(np.unique(request.start_steps)) == {0, 2, 3, 4, 5, 6, 8}
    assert case.crop is not None and case.crop[0] < 150 and case.crop[2] > 220


def test_expand_keeps_the_picture_and_fills_only_beyond_it():
    case = expand_case("a", PICTURE, "hills", right=200)
    height, width = case.mask.shape
    edge = width * 400 / 600
    assert case.mask[:, : int(edge) - 8].max() == 0 and case.mask[:, int(edge) + 8 :].min() == 1
    assert case.strip is not None and case.strip[height // 2, int(edge) - 24] > 0 and case.strip[height // 2, 10] == 0


def test_refused_areas_raise():
    with pytest.raises(ValueError, match="empty-mask"):
        replace_case("a", PICTURE, np.zeros((300, 400), np.float32), "hills")
    with pytest.raises(ValueError, match="no-extension"):
        expand_case("a", PICTURE, "hills")


def test_text_to_image_runs_the_whole_schedule():
    assert generate("hills", 7).steps == 8


def test_names_sort_by_scene_seed_and_variant():
    assert picture_path(Path("o"), "hill_top", 7, "today").as_posix() == "o/hill_top-007-today.png"
    assert picture_path(Path("o"), "hill", 101, "today", BY_SCENE).as_posix() == "o/hill/hill-101-today.png"
    with pytest.raises(ValueError, match="underscores"):
        picture_path(Path("o"), "hill-top", 7, "today")
    with pytest.raises(ValueError, match="needs scene"):
        picture_path(Path("o"), "hill", 7, "today", "{scene}/{variant}")


@pytest.mark.parametrize("layout", ["{scene}-{seed}-{variant}", BY_SCENE, "s{seed}/{scene}-{seed}-{variant}"])
def test_runner_reuses_records_and_refuses_changed_settings(tmp_path, layout):
    case, app = refine_case("a", PICTURE, "hills"), NoModel()
    for _ in range(2):
        run(tmp_path, [case], {"today": refine}, [1, 2], app, layout=layout)
    assert app.renders == 2
    record = json.loads((tmp_path / "runs.json").read_text())[layout.format(scene="a", seed="001", variant="today") + ".png"]
    assert record["settings"]["prompt"] == "hills" and record["settings"]["steps"] == 4

    def more_steps(case: Case, seed: int) -> Img2ImgRequest:
        return refine(case, seed, effort=8)

    with pytest.raises(SettingsChanged, match="steps"):
        run(tmp_path, [case], {"today": more_steps}, [1], app, layout=layout)
    results_sheet(tmp_path / "sheet.png", tmp_path, [case], ["today"], [1, 2], layout=layout, zoom={"a": (0.2, 0.2, 0.3)})
    assert Image.open(tmp_path / "sheet.png").width > 4 * 420


def test_context_dims_what_the_model_did_not_see():
    white = Image.new("RGB", (400, 300), "white")
    case = replace_case("a", white, area(), "hills")
    assert case.crop is not None
    shown = np.asarray(context_picture(case))
    assert shown[2, 2, 0] < 100 and shown[150, 185, 0] == 255


SCENE = Image.fromarray((np.random.default_rng(2).random((832, 1216, 3)) * 255).astype(np.uint8))
CLOSER = Step(0.5, 0.5, 2, "hills")


def test_zoom_steps_continue_from_the_picture_before(tmp_path):
    chain = ZoomChain(tmp_path, SCENE, app=NoModel())
    chain.add(CLOSER, Step(0.25, 0.5, 2, "a hut"))
    assert [r["box"] for r in chain.steps] == [(304, 208, 608, 416), (304, 312, 304, 208)]
    first, second = (Image.open(tmp_path / r["file"]) for r in chain.steps)
    expected = np.asarray(first.convert("RGB").crop((0, 208, 608, 624)).resize((1216, 832), Image.Resampling.BILINEAR), int)
    # the crop's rim differs: here it has no neighbours to mix in
    assert np.abs(expected - np.asarray(second, int))[4:-4, 4:-4].max() <= 2
    with pytest.raises(ValueError, match="beyond the scene"):
        ZoomChain(tmp_path / "edge", SCENE, app=NoModel()).add(Step(0.9, 0.5, 2, "hills"))


def test_tries_are_chosen_from_and_nothing_is_overwritten(tmp_path):
    chain = ZoomChain(tmp_path, SCENE, app=NoModel())
    chain.add(CLOSER)
    chain.tries([CLOSER, Step(0.4, 0.5, 2, "a hut")], seeds=[1, 2])
    chain.take(3)
    assert [(r["prompt"], r["seed"]) for r in chain.steps] == [("hills", 101), ("a hut", 1)]
    with pytest.raises(ValueError, match="changed"):
        chain.take(1)
    chain.back_to(1)
    chain.add(CLOSER)
    again = ZoomChain(tmp_path, SCENE, app=NoModel())
    assert again.steps[1]["file"] == "pictures/step02-101-take05.png"
    assert len(list((tmp_path / "pictures").iterdir())) == 6


def test_the_app_opens_a_written_project(tmp_path):
    chain, path = ZoomChain(tmp_path, SCENE, app=NoModel()), tmp_path / "zoom.webp"
    chain.add(CLOSER)
    write_project(path, "Hills", chain.sprites())
    opened = call("readProject", file=str(path))
    assert opened["meta"]["version"] == opened["currentVersion"], "the app's format has changed: update project.py"
    assert opened["rasters"] == 2 and opened["meta"]["name"] == "Hills"
    made = opened["meta"]["sprites"][1]["provenance"]
    assert (made["prompt"], made["seed"], made["retainPercent"], made["effort"]) == ("hills", 101, 70, 4)
    assert Image.open(path).size == (1216, 832)  # the cover, for viewers
    for written, read in zip(chain.sprites(), read_project(path), strict=True):
        assert read.box == pytest.approx(written.box) and read.name == written.name
        assert np.array_equal(np.asarray(read.image.convert("RGB")), np.asarray(written.image))


def test_view_draws_later_sprites_on_top():
    red, blue = (Sprite(Image.new("RGB", (8, 8), c), b) for c, b in (("red", (0, 0, 8, 8)), ("blue", (4, 0, 4, 8))))
    shown = view([red, blue], (0, 0, 8, 8), (16, 16))
    assert shown.getpixel((7, 8)) == (255, 0, 0, 255) and shown.getpixel((8, 8)) == (0, 0, 255, 255)


def test_the_way_back_shows_every_sprite_whole():
    sprites = [Sprite(SCENE, (0, 0, 1216, 832)), Sprite(SCENE, (500, 300, 608, 416)), Sprite(SCENE, (510, 310, 60.8, 41.6))]
    frames = plan(sprites, (300, 200), 1, (0.5, 0.5))
    closest = min(range(len(frames)), key=lambda i: frames[i].camera.width)
    x, y, w, h = sprites[1].box

    def whole(camera):
        half_w, half_h = camera.width / 2, camera.width / 3
        return camera.x - half_w <= x and x + w <= camera.x + half_w and camera.y - half_h <= y and y + h <= camera.y + half_h

    shown = [f.camera.width for f in frames[closest:] if whole(f.camera)]
    assert min(shown) < 1.25 * w  # as close as on the way in


def test_a_film_loops_and_reaches_the_last_sprite(tmp_path):
    sprites = [Sprite(SCENE, (0, 0, 1216, 832)), Sprite(SCENE, (304, 208, 608, 416)), Sprite(SCENE, (456, 312, 304, 208))]
    frames = plan(sprites, (300, 200), 1, (0.5, 0.5))
    assert frames[0].camera == frames[-1].camera and frames[-1].alphas == (1, 0, 0)
    closest = min(frames, key=lambda f: f.camera.width)
    assert closest.alphas == (1, 1, 1) and closest.camera.width == pytest.approx(304 * 0.8, rel=0.01)
    if shutil.which("ffmpeg") is None:
        pytest.skip("needs ffmpeg")
    report = film(sprites, tmp_path / "zoom.mp4", size=(300, 200), poster=tmp_path / "poster.png")
    assert report.vmaf is not None and report.vmaf > 80  # far lower when the wrong frames are compared
    probe = ["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,color_space,nb_frames", "-of", "csv=p=0"]
    found = subprocess.run([*probe, str(tmp_path / "zoom.mp4")], capture_output=True, text=True, check=True).stdout
    assert found.strip() == f"h264,bt709,{round(report.seconds * 30)}"
