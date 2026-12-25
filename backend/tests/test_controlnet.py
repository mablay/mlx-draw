"""ControlNet module + UNet residual hook on a tiny config (CPU-only).

Proves the structure, not parity with the real weights: residual count and shapes match the UNet's skip list,
the UNet hook is a no-op with zero residuals, residuals change the output,
and the sampler window skips the ControlNet pass.
"""

from __future__ import annotations

from typing import Any, cast

import mlx.core as mx
import pytest

from mlxdraw_backend.pipeline.controlnet import (
    ControlNet,
    ControlNetConfig,
    ControlSpec,
    map_controlnet_weights,
)
from mlxdraw_backend.pipeline.mlx_vendor.config import UNetConfig
from mlxdraw_backend.pipeline.mlx_vendor.unet import UNetModel

TEXT_DIM = 16
TIME_DIM = 8
LATENT = 8


def _ints(*v: int) -> Any:
    return cast(Any, v)


def _strs(*v: str) -> Any:
    return cast(Any, v)


UNET = UNetConfig(
    in_channels=4,
    out_channels=4,
    block_out_channels=_ints(32, 64),
    layers_per_block=_ints(2, 2),
    transformer_layers_per_block=_ints(1, 1),
    num_attention_heads=_ints(2, 4),
    cross_attention_dim=_ints(TEXT_DIM, TEXT_DIM),
    norm_num_groups=32,
    down_block_types=_strs("DownBlock2D", "CrossAttnDownBlock2D"),
    up_block_types=_strs("UpBlock2D", "CrossAttnUpBlock2D"),
    addition_embed_type="text_time",
    addition_time_embed_dim=TIME_DIM,
    projection_class_embeddings_input_dim=TEXT_DIM + 6 * TIME_DIM,
)
CONFIG = ControlNetConfig(
    unet=UNET, conditioning_embedding_out_channels=_ints(4, 8, 16, 32)
)


def _inputs():
    mx.random.seed(0)
    sample = mx.random.normal((1, LATENT, LATENT, 4))
    encoder = mx.random.normal((1, 5, TEXT_DIM))
    text_time = (mx.random.normal((1, TEXT_DIM)), mx.array([[64.0, 64, 0, 0, 64, 64]]))
    cond = mx.random.uniform(shape=(1, LATENT * 8, LATENT * 8, 3))
    return sample, mx.array([10.0]), encoder, text_time, cond


def _models() -> tuple[UNetModel, ControlNet]:
    unet, net = UNetModel(UNET), ControlNet(CONFIG)
    mx.eval(unet.parameters(), net.parameters())
    return unet, net


def test_residual_count_and_shapes_match_unet_skips() -> None:
    _unet, net = _models()
    sample, t, enc, tt, cond = _inputs()
    down, mid = net(sample, t, enc, tt, [cond], [2], 1.0)
    # conv_in + 2 resnets + downsample + 2 resnets = 6 skips for two levels
    assert len(down) == 6
    assert [r.shape[-1] for r in down] == [32, 32, 32, 32, 64, 64]
    assert [r.shape[1] for r in down] == [LATENT] * 3 + [LATENT // 2] * 3
    assert mid.shape == (1, LATENT // 2, LATENT // 2, 64)


def test_unet_hook_is_noop_with_zero_residuals() -> None:
    unet, net = _models()
    sample, t, enc, tt, cond = _inputs()
    down, mid = net(sample, t, enc, tt, [cond], [2], 1.0)
    base = unet(sample, t, enc, text_time=tt)
    zero = unet(
        sample,
        t,
        enc,
        text_time=tt,
        down_residuals=[mx.zeros_like(r) for r in down],
        mid_residual=mx.zeros_like(mid),
    )
    assert bool(mx.array_equal(base, zero))
    shifted = unet(
        sample,
        t,
        enc,
        text_time=tt,
        down_residuals=[mx.ones_like(r) for r in down],
        mid_residual=mx.ones_like(mid),
    )
    assert float(mx.abs(shifted - base).max()) > 0


def test_unet_rejects_wrong_residual_count() -> None:
    unet, _net = _models()
    sample, t, enc, tt, _cond = _inputs()
    with pytest.raises(ValueError, match="down residuals"):
        unet(sample, t, enc, text_time=tt, down_residuals=[mx.zeros((1,))])


def test_union_scale_zero_equals_no_residual() -> None:
    _unet, net = _models()
    sample, t, enc, tt, cond = _inputs()
    down, mid = net(sample, t, enc, tt, [cond], [2], 0.0)
    assert all(float(mx.abs(r).max()) == 0.0 for r in down)
    assert float(mx.abs(mid).max()) == 0.0


def test_window_skips_controlnet_pass() -> None:
    _unet, net = _models()
    _s, _t, _e, _tt, cond = _inputs()
    spec = ControlSpec(net, [cond], [2], 1.0, 0.0, 0.5)
    assert [spec.active(i, 4) for i in range(4)] == [True, True, False, False]
    with pytest.raises(ValueError, match="window"):
        ControlSpec(net, [cond], [2], 1.0, 0.6, 0.5)
    with pytest.raises(ValueError, match="8x"):
        spec.check_shape((1, LATENT * 2, LATENT * 2, 4))


def test_in_proj_split_maps_to_query_key_value() -> None:
    packed = mx.arange(12 * 4, dtype=mx.float32).reshape(12, 4)
    pairs = dict(
        map_controlnet_weights("transformer_layes.0.attn.in_proj_weight", packed)
    )
    assert set(pairs) == {
        "transformer_layes.0.attn.query_proj.weight",
        "transformer_layes.0.attn.key_proj.weight",
        "transformer_layes.0.attn.value_proj.weight",
    }
    assert bool(
        mx.array_equal(pairs["transformer_layes.0.attn.key_proj.weight"], packed[4:8])
    )


def test_fade_ramps_scale_and_skips_the_pass_at_zero() -> None:
    _unet, net = _models()
    _s, _t, _e, _tt, cond = _inputs()
    spec = ControlSpec(net, [cond], [2], 0.4, fade=1.0)
    factors = [spec.factor(i, 5) for i in range(5)]
    assert factors == pytest.approx([1.0, 0.75, 0.5, 0.25, 0.0])
    assert spec.scale_at(1, 5) == pytest.approx(0.3)
    assert [spec.active(i, 5) for i in range(5)] == [True, True, True, True, False]
    multi = ControlSpec(net, [cond, cond], [2, 6], [0.4, 0.2], fade=0.5)
    assert multi.scale_at(4, 5) == pytest.approx([0.2, 0.1])
    assert ControlSpec(net, [cond], [2], 0.4).scale_at(3, 5) == pytest.approx(0.4)


def test_fade_two_reaches_zero_at_half_and_stays() -> None:
    _unet, net = _models()
    _s, _t, _e, _tt, cond = _inputs()
    spec = ControlSpec(net, [cond], [2], 0.4, fade=2.0)
    factors = [spec.factor(i, 8) for i in range(8)]
    assert factors[:4] == pytest.approx([1.0, 5 / 7, 3 / 7, 1 / 7])
    assert factors[4:] == [0.0] * 4
    with pytest.raises(ValueError, match="fade"):
        ControlSpec(net, [cond], [2], 0.4, fade=-1.0)
