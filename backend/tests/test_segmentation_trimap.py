"""Trimap geometry and the crop-and-resize path around the matting model."""

import numpy as np
from PIL import Image

from mlxdraw_backend.segmentation.matting import MATTE_MAX_SIDE, TrimapMatter
from mlxdraw_backend.segmentation.trimap import (
    TRIMAP_UNKNOWN,
    band_width,
    build_trimap,
    dilate,
    erode,
)


def _disk(size: int, radius: int) -> np.ndarray:
    yy, xx = np.mgrid[:size, :size]
    return ((yy - size // 2) ** 2 + (xx - size // 2) ** 2 <= radius**2).astype(
        np.float32
    )


def test_dilate_grows_a_point_into_a_disk():
    point = np.zeros((21, 21), dtype=bool)
    point[10, 10] = True
    grown = dilate(point, 5)
    assert grown[10, 15] and grown[5, 10] and not grown[10, 16] and not grown[15, 15]


def test_erode_shrinks_and_treats_the_border_as_background():
    full = np.ones((20, 20), dtype=bool)
    eroded = erode(full, 3)
    assert not eroded[0, 10] and not eroded[2, 10] and eroded[3, 10] and eroded[10, 10]


def test_trimap_band_is_centred_on_the_edge():
    trimap = build_trimap(_disk(101, 30), band=10)
    assert trimap[50, 50] == 1.0 and trimap[0, 0] == 0.0
    assert trimap[50, 80] == TRIMAP_UNKNOWN  # on the edge
    assert trimap[50, 26] == 1.0 and trimap[50, 24] == TRIMAP_UNKNOWN
    assert trimap[50, 76] == TRIMAP_UNKNOWN and trimap[50, 86] == 0.0


def test_band_scales_with_the_crop_and_has_a_floor():
    assert band_width(MATTE_MAX_SIDE, MATTE_MAX_SIDE) == 40
    assert band_width(512, MATTE_MAX_SIDE) == 20
    assert band_width(10, MATTE_MAX_SIDE) == 6


class _EchoModel:
    """Returns 0.7 everywhere so the trimap alone bounds the result."""

    def __init__(self) -> None:
        self.shapes: list[tuple[int, ...]] = []

    def matte(self, image: np.ndarray, trimap: np.ndarray) -> np.ndarray:
        self.shapes.append(image.shape)
        return np.full(trimap.shape, 0.7, dtype=np.float32)


def test_matter_bounds_alpha_by_the_trimap_and_stays_inside_the_crop():
    model = _EchoModel()
    binary = _disk(200, 50)
    alpha = TrimapMatter(model).alpha(Image.new("RGB", (200, 200)), binary)  # type: ignore[arg-type]
    assert alpha.shape == (200, 200)
    assert alpha[100, 100] == 1.0  # known foreground
    assert alpha[0, 0] == 0.0 and alpha[5, 100] == 0.0  # outside the grown crop box
    edge = alpha[100, 150]
    assert 0.0 < edge < 1.0  # unknown band takes the model's value
    assert max(model.shapes[0][:2]) < 200  # only the crop was matted


def test_matter_caps_the_crop_and_resizes_alpha_back():
    model = _EchoModel()
    binary = np.zeros((1500, 2200), dtype=np.float32)
    binary[100:1400, 100:2100] = 1.0
    alpha = TrimapMatter(model).alpha(Image.new("RGB", (2200, 1500)), binary)  # type: ignore[arg-type]
    assert alpha.shape == (1500, 2200)
    assert max(model.shapes[0][:2]) <= MATTE_MAX_SIDE
    assert alpha[750, 1100] == 1.0


def test_matter_returns_zeros_for_an_empty_selection():
    alpha = TrimapMatter(_EchoModel()).alpha(  # type: ignore[arg-type]
        Image.new("RGB", (30, 20)), np.zeros((20, 30), dtype=np.float32)
    )
    assert alpha.shape == (20, 30) and not alpha.any()
