import mlx.core as mx
import numpy as np
import pytest

import mlxdraw_backend.pipeline.render as render_module
from mlxdraw_backend.imaging.auto_color import MAX_GAIN, SPAN, Stretch, auto_color
from mlxdraw_backend.pipeline.render import RenderHooks, model_input


def _two_areas(n: int = 192, edge: int = 96) -> np.ndarray:
    """A blue area left of `edge` and an orange one right of it."""
    img = np.empty((n, n, 3), np.float32)
    img[:, :edge] = (0.2, 0.3, 0.6)
    img[:, edge:] = (0.8, 0.5, 0.2)
    return img


def _haze(seed: int = 0) -> np.ndarray:
    """Low contrast around a different level in each channel."""
    noise = np.random.default_rng(seed).random((128, 192, 3), dtype=np.float32)
    return 0.4 * noise + np.array([0.45, 0.35, 0.25], np.float32)


# --- correction ---------------------------------------------------------------


def test_an_unchanged_picture_stays_as_it_is():
    s = np.random.default_rng(0).random((128, 192, 3), dtype=np.float32)
    out = auto_color(s, s)
    assert out.shape == s.shape and out.dtype == np.float32
    assert np.array_equal(out, s)


def test_each_area_gets_its_own_correction():
    s = _two_areas()
    r = s.copy()
    r[:, :96] += 0.05  # opposite drift on the two sides of the outline
    r[:, 96:] -= 0.05
    out = auto_color(s, r)
    # Fully corrected up to the outline: nothing spills across it.
    assert np.abs(out - s).max() < 0.01


def test_a_moved_outline_leaves_no_halo():
    r = _two_areas(edge=104)
    out = auto_color(_two_areas(edge=96), r)
    assert np.abs(out - r).max() < 0.02


def test_a_small_new_feature_keeps_its_colour():
    s = np.full((192, 192, 3), 0.5, np.float32)
    r = s - 0.05
    r[92:100, 92:100] = (0.9, 0.1, 0.1)
    out = auto_color(s, r)
    # It moves with its surroundings and is not pulled towards the source.
    assert np.abs(out[96, 96] - (0.95, 0.15, 0.15)).max() < 0.01
    assert np.abs(out[20, 20] - 0.5).max() < 0.01


# --- stretch ------------------------------------------------------------------


def test_haze_gets_full_contrast_and_comes_back():
    s = _haze()
    stretch = Stretch.of(s)
    shown = stretch.apply(s)
    low, high = np.percentile(shown, (0.5, 99.5), axis=(0, 1))
    assert np.allclose(high - low, SPAN, atol=0.01)
    assert np.allclose((high + low) / 2, 0.5, atol=0.01)  # the tint is gone
    assert np.abs(stretch.undo(shown) - s).max() < 0.01


def test_a_flat_picture_is_not_stretched_without_limit():
    assert np.allclose(Stretch.of(np.full((64, 64, 3), 0.7, np.float32)).gain, MAX_GAIN)


def test_a_small_light_in_haze_keeps_its_brightness():
    s = _haze()
    s[60:64, 60:64] = 1.0
    stretch = Stretch.of(s)
    shown = stretch.apply(s)
    assert stretch.undo(shown)[62, 62].max() < 0.9  # beyond the stretched range
    assert np.abs(stretch.undo_redraw(shown, s) - s).max() < 1e-5
    # Where the redraw has no light any more, none is added.
    dark = np.full_like(s, 0.5)
    assert np.array_equal(stretch.undo_redraw(dark, s), stretch.undo(dark))


# --- render -------------------------------------------------------------------


def test_only_auto_color_changes_what_the_model_sees():
    s = _haze()
    assert model_input(s, False) is s
    assert np.array_equal(model_input(s, True), Stretch.of(s).apply(s))


def test_previews_and_the_screen_see_the_picture_without_the_stretch():
    s = _haze()
    stretch = Stretch.of(s)
    screened: list[np.ndarray] = []
    sent: list[np.ndarray] = []

    def screen(step: int, image: np.ndarray) -> tuple[np.ndarray, bool]:
        screened.append(image)
        return image, False

    class Previewer:
        def decode(self, x0: mx.array) -> mx.array:
            return mx.array(stretch.apply(s))[None]

    hooks = RenderHooks(
        on_preview=lambda image, hidden: sent.append(np.asarray(image)),
        screen=screen,
        screen_steps=frozenset({1}),
    )
    hook = render_module._step_hook(hooks, Previewer(), frozenset({1, 2}), 2, stretch)  # type: ignore[arg-type]
    for step in range(2):
        hook(step, mx.zeros(1))
    assert len(screened) == 1 and len(sent) == 2
    for image in (*screened, *sent):
        assert image[0] == pytest.approx(s, abs=0.01)
