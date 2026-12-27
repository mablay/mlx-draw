"""Caption input size tests (CPU-only): large images shrink, small ones stay."""

import pytest
from PIL import Image

from mlxdraw_backend.vlm import VlmService
from mlxdraw_backend.vlm.image_size import NATURAL_SIDE, fit_input


@pytest.mark.parametrize("size", [(1024, 1024), (832, 1216), (4000, 3000), (3200, 320)])
def test_large_image_shrinks_to_the_natural_area_with_its_aspect(size: tuple[int, int]):
    fitted = fit_input(Image.new("RGB", size))
    assert fitted.width * fitted.height == pytest.approx(NATURAL_SIDE**2, rel=0.01)
    assert fitted.width / fitted.height == pytest.approx(size[0] / size[1], rel=0.01)


@pytest.mark.parametrize("size", [(8, 8), (768, 768), (512, 1024)])
def test_image_within_the_natural_area_stays_as_it_is(size: tuple[int, int]):
    image = Image.new("RGB", size)
    assert fit_input(image) is image


def test_extreme_shape_keeps_at_least_one_pixel():
    assert min(fit_input(Image.new("RGB", (2_000_000, 1))).size) == 1


def test_captions_shrink_the_image_and_describe_does_not(monkeypatch: pytest.MonkeyPatch):
    seen: list[tuple[int, int]] = []

    def generate(_prompt: str, image: Image.Image, _max_tokens: int, *_: object) -> str:
        seen.append(image.size)
        return "answer"

    service = VlmService()
    monkeypatch.setattr(service, "_generate", generate)
    image = Image.new("RGB", (1024, 1024))
    service.caption(image, "short")
    service.describe(image, "What is this?")
    assert seen == [(NATURAL_SIDE, NATURAL_SIDE), (1024, 1024)]
