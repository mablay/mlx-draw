"""Cell classification of a camera-projected point grid (CPU-only, synthetic)."""

import numpy as np

from mlxdraw_backend.geometry import CUT, INVALID, KEEP, TRANSPARENT, classify_cells
from mlxdraw_backend.geometry.classify import _label
from mlxdraw_backend.geometry.service import build_prediction, grid_size

SIZE = 40


def _plane(depth_left: float = 2.0, depth_right: float = 2.0, step_col: int = SIZE // 2):
    """A fronto-parallel plane whose right part sits at another depth."""
    ys, xs = np.mgrid[0:SIZE, 0:SIZE].astype(np.float32)
    z = np.where(xs < step_col, depth_left, depth_right).astype(np.float32)
    points = np.stack([(xs / SIZE) * z, (ys / SIZE) * z, z], axis=-1)
    return points


def test_flat_plane_is_all_keep():
    points = _plane()
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), np.full((SIZE, SIZE), 255))
    assert cells.shape == (SIZE - 1, SIZE - 1)
    assert cells.dtype == np.uint8
    assert (cells == KEEP).all()


def test_depth_step_cuts_exactly_the_cells_across_it():
    points = _plane(2.0, 40.0)
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), np.full((SIZE, SIZE), 255))
    step = SIZE // 2
    assert (cells[:, step - 1] == CUT).all()
    assert (cells[:, : step - 1] == KEEP).all()
    assert (cells[:, step:] == KEEP).all()


def test_alpha_cutout_is_transparent_and_does_not_skew_the_median():
    points = _plane()
    alpha = np.zeros((SIZE, SIZE), np.uint8)
    alpha[10:30, 10:30] = 255
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), alpha)
    assert (cells[11:29, 11:29] == KEEP).all()
    assert (cells[:8, :] == TRANSPARENT).all()
    assert (cells[:, 31:] == TRANSPARENT).all()
    # the rim, where some corners are visible, is geometry rather than backdrop
    assert (cells[9, 12:28] != TRANSPARENT).all()


def test_backdrop_depth_behind_a_cutout_is_not_a_wall():
    """A distant backdrop around a visible object never cuts the object."""
    points = _plane()
    alpha = np.zeros((SIZE, SIZE), np.uint8)
    alpha[10:30, 10:30] = 255
    points[alpha == 0] *= 50.0  # backdrop far behind the cut-out
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), alpha)
    assert (cells[11:29, 11:29] == KEEP).all()
    assert (cells[:8, :] == TRANSPARENT).all()


def test_depth_step_inside_a_cutout_still_cuts():
    points = _plane(2.0, 40.0)
    alpha = np.zeros((SIZE, SIZE), np.uint8)
    alpha[5:35, 5:35] = 255
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), alpha)
    assert (cells[6:33, SIZE // 2 - 1] == CUT).all()


def test_cells_with_a_corner_outside_the_model_mask_are_invalid():
    valid = np.ones((SIZE, SIZE), bool)
    valid[:5, :] = False
    cells = classify_cells(_plane(), valid, np.full((SIZE, SIZE), 255))
    assert (cells[:5, :] == INVALID).all()
    assert (cells[6:, :] == KEEP).all()


def test_small_floating_debris_counts_as_cut_but_the_main_surface_stays():
    points = _plane()
    # a 3x3 vertex patch floating in front of the plane, away from its border
    points[5:8, 5:8, 2] = 0.2
    points[5:8, 5:8, :2] *= 0.1
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), np.full((SIZE, SIZE), 255))
    assert (cells[15:, 15:] == KEEP).all()
    assert (cells[5:7, 5:7] == CUT).all()


def test_a_small_sprite_is_not_erased_by_the_debris_rule():
    size = 6
    points = _plane()[:size, :size]
    cells = classify_cells(points, np.ones((size, size), bool), np.full((size, size), 255))
    assert (cells == KEEP).all()


def test_everything_transparent_or_invalid_yields_no_geometry():
    points = _plane()
    cells = classify_cells(points, np.ones((SIZE, SIZE), bool), np.zeros((SIZE, SIZE)))
    assert (cells == TRANSPARENT).all()
    cells = classify_cells(points, np.zeros((SIZE, SIZE), bool), np.full((SIZE, SIZE), 255))
    assert (cells == INVALID).all()


def test_label_joins_diagonal_neighbours_and_separates_patches():
    mask = np.zeros((6, 6), bool)
    mask[0, 0] = mask[1, 1] = mask[2, 2] = True
    mask[5, 5] = True
    labels = _label(mask)
    assert labels[0, 0] == labels[1, 1] == labels[2, 2] != 0
    assert labels[5, 5] not in (0, labels[0, 0])
    assert (labels[~mask] == 0).all()


def test_label_follows_a_long_snake():
    mask = np.zeros((9, 9), bool)
    mask[0::2, :] = True
    mask[1, 8] = mask[3, 0] = mask[5, 8] = mask[7, 0] = True
    labels = _label(mask)
    assert len(np.unique(labels[mask])) == 1


def test_grid_size_caps_the_longest_side_and_never_upsamples():
    assert grid_size(2048, 1024) == (512, 256)
    assert grid_size(300, 200) == (300, 200)


def test_build_prediction_flips_to_y_up_and_samples_a_coarse_grid():
    size = 1024
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    points = np.stack([xs / size, ys / size, np.full_like(xs, 3.0)], axis=-1)
    valid = np.ones((size, size), bool)
    alpha = np.full((size, size), 255, np.uint8)
    out = build_prediction(points, valid, np.eye(3), alpha)
    assert (out.width, out.height) == (512, 512)
    assert out.points.dtype == np.float16
    assert out.cells.shape == (511, 511)
    assert (out.points[..., 2] == np.float16(-3.0)).all()  # looks down -z
    assert out.points[0, 0, 1] > out.points[-1, 0, 1]  # y grows upward
    assert (out.cells == KEEP).all()
