"""The masked sampling loop on a stand-in model: what each step may change."""

import mlx.core as mx
import numpy as np

from mlxdraw_backend.pipeline.inpaint import sample_inpaint, step_masks


class _Paints:
    """Predicts a clean latent of 5 everywhere and records what it was shown."""

    sigma_max = 10.0

    def __init__(self) -> None:
        self.seen: list[np.ndarray] = []

    def predict_x0(self, x, sigma, i, total, conditioning, text_time):
        self.seen.append(np.asarray(x))
        return mx.full(x.shape, 5.0)


SIGMAS = [10.0, 3.0, 1.0, 0.0]


def _run(masks: list[mx.array]) -> tuple[_Paints, list[np.ndarray]]:
    model = _Paints()
    source = mx.ones((1, 1, 4, 4))
    noise = mx.zeros((1, 1, 4, 4))
    mx.random.seed(1)
    frames, _ = sample_inpaint(model, source, masks, SIGMAS, mx.zeros((1,)), None, noise)
    return model, [np.asarray(f)[0, 0, :, 0] for f in frames]


def test_a_block_is_held_at_the_source_until_its_start_step():
    model, frames = _run(step_masks(np.array([[0, 1, 2, 3]]), 3))
    assert [f.tolist() for f in frames] == [[5, 1, 1, 1], [5, 5, 1, 1], [5, 5, 5, 1]]
    # before its start step the model sees the source there, not its own drawing
    assert model.seen[1][0, 0, 2, 0] == 1 and model.seen[2][0, 0, 3, 0] == 1


def test_one_mask_for_every_step_blends_by_its_value():
    _, frames = _run([mx.array([[1.0, 0.5, 0.25, 0.0]])] * 3)
    assert all(f.tolist() == [5, 3, 2, 1] for f in frames)
