"""Single-file checkpoint remap: entries that carry no weights are dropped."""

import mlx.core as mx

from mlxdraw_backend.models.inflight import remap_clip_big, remap_clip_l

POSITION_IDS = "text_model.embeddings.position_ids"


def test_position_ids_are_dropped_from_both_text_encoders():
    ids = mx.zeros((1, 77))
    weight = mx.zeros((4, 4))

    clip_l = remap_clip_l({POSITION_IDS: ids, "text_model.final_layer_norm.weight": weight})
    clip_big = remap_clip_big(
        {f"transformer.{POSITION_IDS}": ids, "text_projection": weight}
    )

    assert set(clip_l) == {"text_model.final_layer_norm.weight"}
    assert set(clip_big) == {"text_projection.weight"}
