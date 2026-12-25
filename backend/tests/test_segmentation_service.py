"""SegmentationService decoder-call contract (CPU-only, stubbed SAM model).

The service runs SAM's single-image decoder directly: one point asks for the
three ambiguity candidates and returns them sorted by coverage, two or more
points ask for the single-mask output. Prompts are scaled from the image's
own pixel space into SAM's square input space. A fake model stands in for
the checkpoint, so these run without the segmentation extra.
"""

from typing import Any, cast

import mlx.core as mx
import numpy as np
import pytest
from PIL import Image

from mlxdraw_backend.segmentation import SegmentationService
from mlxdraw_backend.segmentation import service as service_module
from mlxdraw_backend.segmentation.service import (
    SAM_IMAGE_SIZE,
    InvalidCandidateError,
    pick_default,
)

WIDTH, HEIGHT = 64, 32
LOW = 8  # fake low-res logit grid


class FakeModel:
    """Records decoder calls; candidate k covers the left k/3 of the frame."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def predict_from_encoded(
        self,
        encoded: dict,
        point_coords: mx.array,
        point_labels: mx.array,
        mask_input: mx.array | None = None,
        multimask_output: bool = True,
    ) -> dict:
        self.calls.append(
            {
                "coords": np.array(point_coords),
                "labels": np.array(point_labels),
                "multimask": multimask_output,
                "mask_input": None if mask_input is None else np.array(mask_input),
            }
        )
        count = 3 if multimask_output else 1
        masks = np.full((1, count, LOW, LOW), -10.0, dtype=np.float32)
        for k in range(count):
            masks[0, k, :, : (k + 1) * LOW // 3] = 10.0
        if mask_input is not None:
            # The output echoes the prior's width so tests can trace it.
            width = int((np.array(mask_input)[0, 0, 0] > 0).sum())
            masks[0, 0, :, :] = -10.0
            masks[0, 0, :, :width] = 10.0
        # The middle candidate scores best when there are three.
        ious = np.array([[0.5, 0.9, 0.7]], dtype=np.float32)[:, :count]
        return {"low_res_masks": mx.array(masks), "ious": mx.array(ious)}


class FakeHead:
    """Matting stub: constant alpha 0.8 everywhere."""

    def __init__(self) -> None:
        self.binaries: list[np.ndarray] = []

    def alpha(self, image: Image.Image, binary: np.ndarray) -> np.ndarray:
        self.binaries.append(binary)
        return np.full((image.height, image.width), 0.8, dtype=np.float32)


def _service() -> tuple[SegmentationService, FakeModel]:
    service = SegmentationService()
    model = FakeModel()
    service._model = model  # inject the stub checkpoint
    service._states["sha"] = {}  # skip the image encode
    service._matting_failed = True  # no matting model unless a test injects one
    return service, model


def _matte_service() -> tuple[SegmentationService, FakeHead]:
    service, _model = _service()
    head = FakeHead()
    service._matting = cast(Any, head)
    return service, head


def _image() -> Image.Image:
    return Image.new("RGB", (WIDTH, HEIGHT))


def test_single_point_returns_candidates_sorted_by_coverage():
    service, model = _service()
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)])

    assert model.calls[0]["multimask"] is True
    coverages = [c.coverage for c in prediction.candidates]
    assert coverages == sorted(coverages)
    assert len(coverages) == 3
    # score is carried through to the sorted candidates
    assert [round(c.score, 2) for c in prediction.candidates] == [0.5, 0.9, 0.7]
    # the default is the largest candidate (the whole object)
    assert prediction.chosen == 2
    chosen = prediction.candidates[prediction.chosen]
    assert chosen.mask01[:, -2:].min() > 0.99
    assert (chosen.width, chosen.height) == (WIDTH, HEIGHT)


def test_pick_default_is_the_largest_candidate():
    assert pick_default([0.1, 0.4, 0.8]) == 2
    assert pick_default([0.8, 0.1, 0.4]) == 0
    assert pick_default([0.3]) == 0


def test_multiple_points_use_the_single_mask_output():
    service, model = _service()
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1), (48.0, 24.0, 0)])

    assert len(prediction.candidates) == 1
    assert prediction.chosen == 0
    call = model.calls[-1]
    assert call["multimask"] is False
    assert call["labels"].tolist() == [[1, 0]]


def test_points_are_scaled_into_sam_input_space():
    service, model = _service()
    service.predict(_image(), "sha", [(16.0, 8.0, 1), (48.0, 24.0, 1)])

    scale_x, scale_y = SAM_IMAGE_SIZE / WIDTH, SAM_IMAGE_SIZE / HEIGHT
    np.testing.assert_allclose(
        model.calls[-1]["coords"][0],
        [[16.0 * scale_x, 8.0 * scale_y], [48.0 * scale_x, 24.0 * scale_y]],
    )


def test_replay_runs_one_decode_per_point_feeding_each_result_forward():
    service, model = _service()
    points = [(16.0, 8.0, 1), (48.0, 24.0, 1), (30.0, 10.0, 0)]
    prediction = service.predict(_image(), "sha", points)

    assert [c["multimask"] for c in model.calls] == [True, False, False]
    assert model.calls[0]["mask_input"] is None
    assert model.calls[1]["mask_input"].shape == (1, 1, LOW, LOW)
    assert model.calls[2]["mask_input"].shape == (1, 1, LOW, LOW)
    assert [c["coords"].shape[1] for c in model.calls] == [1, 2, 3]
    assert len(prediction.candidates) == 1


def test_first_candidate_selects_the_prior_seed():
    widths = {}
    for index in range(3):
        service, model = _service()
        service.predict(
            _image(), "sha", [(16.0, 8.0, 1), (48.0, 24.0, 1)], first_candidate=index
        )
        prior = model.calls[1]["mask_input"]
        widths[index] = int((prior[0, 0, 0] > 0).sum())
    # candidates are ordered small -> large; k covers (k + 1) * LOW // 3 columns
    assert widths == {0: 2, 1: 5, 2: 8}


def test_default_seed_is_the_largest_candidate():
    service, model = _service()
    service.predict(_image(), "sha", [(16.0, 8.0, 1), (48.0, 24.0, 1)])
    assert int((model.calls[1]["mask_input"][0, 0, 0] > 0).sum()) == LOW


def test_first_candidate_is_the_chosen_index_for_one_point():
    service, _model = _service()
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)], first_candidate=0)
    assert prediction.chosen == 0


def test_out_of_range_first_candidate_raises():
    service, _model = _service()
    with pytest.raises(InvalidCandidateError):
        service.predict(_image(), "sha", [(16.0, 8.0, 1)], first_candidate=3)


def test_prior_can_be_switched_off(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(service_module, "USE_PRIOR", False)
    service, model = _service()
    service.predict(_image(), "sha", [(16.0, 8.0, 1), (48.0, 24.0, 1)])
    assert model.calls[1]["mask_input"] is None


def test_matte_answers_the_chosen_candidate_with_real_alpha():
    service, head = _matte_service()
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)], matte=True)

    chosen = prediction.candidates[prediction.chosen]
    # the head ran once, on the chosen (largest) candidate's binary mask
    assert len(head.binaries) == 1
    assert int(head.binaries[0].sum()) == chosen_binary_area(prediction.chosen)
    # alpha is the matting model's answer
    assert chosen.mask01[:, 0] == pytest.approx(0.8)
    assert chosen.mask01.max() == pytest.approx(0.8)
    # coverage and box come from alpha > 0.5
    assert chosen.coverage == pytest.approx(float((chosen.mask01 > 0.5).mean()))
    assert chosen.box[0] == 0


def chosen_binary_area(index: int) -> int:
    """The fake decoder's candidate `index` covers (index + 1) * LOW // 3 of 8 columns."""
    columns = (index + 1) * LOW // 3
    return int(columns / LOW * WIDTH) * HEIGHT


def test_matte_leaves_other_candidates_binary():
    service, _head = _matte_service()
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)], matte=True)
    others = [c for i, c in enumerate(prediction.candidates) if i != prediction.chosen]
    assert others
    assert all(
        c.mask01.max() <= 1.0 and not np.isclose(c.mask01, 0.8).any() for c in others
    )


def test_matte_without_head_answers_the_binary_mask():
    service, _model = _service()
    plain = service.predict(_image(), "sha", [(16.0, 8.0, 1)])
    matted = service.predict(_image(), "sha", [(16.0, 8.0, 1)], matte=True)
    for a, b in zip(plain.candidates, matted.candidates, strict=True):
        np.testing.assert_array_equal(a.mask01, b.mask01)


def test_matte_head_failure_answers_the_binary_mask():
    service, head = _matte_service()

    def boom(*_args: Any) -> np.ndarray:
        raise RuntimeError("head failed")

    head.alpha = boom  # type: ignore[method-assign]
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)], matte=True)
    chosen = prediction.candidates[prediction.chosen]
    assert chosen.mask01.max() <= 1.0 and chosen.coverage > 0.9


def test_without_the_flag_the_head_is_not_run():
    service, head = _matte_service()
    service.predict(_image(), "sha", [(16.0, 8.0, 1)])
    assert head.binaries == []


def test_missing_matting_asset_answers_binary_and_is_retried(
    monkeypatch: pytest.MonkeyPatch,
):
    from mlxdraw_backend.models.assets import AssetError
    from mlxdraw_backend.segmentation import service as service_module

    def missing(*_args: Any, **_kwargs: Any) -> Any:
        raise AssetError("not cached")

    monkeypatch.setattr(service_module, "ensure_asset", missing)
    service, _model = _service()
    service._matting_failed = False
    prediction = service.predict(_image(), "sha", [(16.0, 8.0, 1)], matte=True)
    assert prediction.candidates[prediction.chosen].coverage > 0.9
    assert service._matting is None
    assert service._matting_failed is False  # an absent asset may arrive later
