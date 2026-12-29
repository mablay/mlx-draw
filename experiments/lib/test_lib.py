"""Fast checks without a model:

    uv run --directory backend pytest ../experiments/lib
"""

from __future__ import annotations

import json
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
from lib.naming import BY_SCENE, picture_path
from lib.runner import SettingsChanged, run
from lib.sheets import context_picture, results_sheet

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
