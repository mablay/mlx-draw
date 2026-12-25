"""Entity-mask segmentation geometry tests (CPU-only, no checkpoint): the
coverage ratio and the mask bounding-box crop.

These pin the invariants the `/segment` response relies on: the coverage
ratio (informational — the user judges the result), and the padded,
bounds-clamped crop rectangle the frontend builds the cut-out sprite's
source rectangle from.
"""

import numpy as np
import pytest

from mlxdraw_backend.segmentation import (
    CROP_PADDING,
    binary_coverage,
    crop_mask,
    mask_crop_box,
)


def _blob_mask(width: int, height: int, x0: int, y0: int, x1: int, y1: int) -> np.ndarray:
    mask = np.zeros((height, width), dtype=np.float32)
    mask[y0:y1, x0:x1] = 1.0
    return mask


def test_binary_coverage_counts_masked_pixels():
    mask = _blob_mask(10, 10, 0, 0, 10, 5)  # half the image
    assert binary_coverage(mask) == pytest.approx(0.5)
    assert binary_coverage(np.zeros((8, 8), dtype=np.float32)) == 0.0
    assert binary_coverage(np.ones((8, 8), dtype=np.float32)) == pytest.approx(1.0)


def test_mask_crop_box_grows_by_padding_and_clamps_to_bounds():
    # blob touching the top-left corner: padding clamps at zero
    mask = _blob_mask(100, 80, 0, 0, 10, 8)
    x, y, w, h = mask_crop_box(mask)
    assert (x, y) == (0, 0)
    assert (w, h) == (10 + CROP_PADDING, 8 + CROP_PADDING)

    # blob touching the bottom-right corner: padding clamps at the bounds
    mask = _blob_mask(100, 80, 95, 76, 100, 80)
    x, y, w, h = mask_crop_box(mask)
    assert (x + w, y + h) == (100, 80)
    assert (w, h) == (5 + CROP_PADDING, 4 + CROP_PADDING)

    # centered blob: full padding on every side
    mask = _blob_mask(100, 80, 40, 30, 60, 50)
    assert mask_crop_box(mask) == (
        40 - CROP_PADDING,
        30 - CROP_PADDING,
        20 + 2 * CROP_PADDING,
        20 + 2 * CROP_PADDING,
    )


def test_mask_crop_box_full_coverage_is_whole_image():
    mask = np.ones((16, 12), dtype=np.float32)
    assert mask_crop_box(mask) == (0, 0, 12, 16)


def test_mask_crop_box_rejects_empty_mask():
    with pytest.raises(ValueError):
        mask_crop_box(np.zeros((8, 8), dtype=np.float32))


def test_crop_mask_matches_box_rectangle():
    mask = _blob_mask(20, 16, 6, 4, 12, 10)
    box = mask_crop_box(mask)
    cropped = crop_mask(mask, box)
    assert cropped.shape == (box[3], box[2])
    # the box with padding fully contains the mask: nothing is clipped
    assert np.allclose(crop_mask(mask, box), mask[box[1] : box[1] + box[3], box[0] : box[0] + box[2]])
    assert np.any(cropped > 0.5)
    assert np.any(cropped < 0.5)  # padding keeps some background
