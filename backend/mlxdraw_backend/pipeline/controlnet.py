"""SDXL ControlNet (Union ProMax) on MLX.

The backbone reuses the vendored UNet down and mid blocks. On top of that sit
the conditioning-image embedding, one 1x1 "zero" conv per skip residual, and
(for the union checkpoint) the control-type layers that fuse several
conditions in a single pass. The forward pass follows diffusers'
`ControlNetUnionModel`, including its scaling rules:

- one condition: the ten output residuals are multiplied by its scale;
- several conditions: each condition's features are scaled before fusion and
  the outputs are returned unscaled.

The union fusion block runs `nn.MultiheadAttention` without `batch_first`, so
it attends across the batch axis, not across the condition tokens. The port
reproduces that behavior; at batch size 1 it reduces to the value and output
projections.

Weights load lazily from the diffusers safetensors file. Call
`mx.eval(model.parameters())` to materialize them.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import mlx.core as mx
from mlx import nn
from mlx.utils import tree_flatten, tree_unflatten

from ..models.assets import CONTROLNET_SPEC, ensure_asset
from .mlx_vendor.config import UNetConfig
from .mlx_vendor.model_io import map_unet_weights
from .mlx_vendor.unet import (
    ResnetBlock2D,
    TimestepEmbedding,
    Transformer2D,
    UNetBlock2D,
)

CONTROLNET_UNION_REPO = CONTROLNET_SPEC.repo_id
CONTROLNET_UNION_FILE = CONTROLNET_SPEC.filename
# Source tensor element count of the ProMax checkpoint; the key mapping
# conserves it (splits only).
CONTROLNET_UNION_NUMEL = 1_256_614_800

# xinsir ProMax control-type slots.
CONTROL_TYPE_SCRIBBLE = 2
CONTROL_TYPE_TILE = 6
CONTROL_TYPE_REPAINT = 7  # inpaint / outpaint: the scene with the hole black


class ControlNetError(RuntimeError):
    """Weights do not match the module (unmatched keys, shapes, or size)."""


def _ints(*values: int) -> Any:
    """Multi-element tuple for the vendored config's `Tuple[int]` fields."""
    return cast(Any, values)


def _strs(*values: str) -> Any:
    return cast(Any, values)


@dataclass
class ControlNetConfig:
    """Backbone + control layers. Defaults are the SDXL ProMax checkpoint."""

    unet: UNetConfig
    conditioning_channels: int = 3
    conditioning_embedding_out_channels: tuple[int, ...] = (16, 32, 96, 256)
    # None: dedicated single-condition ControlNet without the union layers.
    num_control_type: int | None = 8
    num_trans_head: int = 8


# Same architecture as the SDXL UNet's down + mid path (3 levels).
SDXL_CONTROLNET_UNET = UNetConfig(
    in_channels=4,
    out_channels=4,
    block_out_channels=_ints(320, 640, 1280),
    layers_per_block=_ints(2, 2, 2),
    transformer_layers_per_block=_ints(1, 2, 10),
    num_attention_heads=_ints(5, 10, 20),
    cross_attention_dim=_ints(2048, 2048, 2048),
    norm_num_groups=32,
    down_block_types=_strs(
        "DownBlock2D", "CrossAttnDownBlock2D", "CrossAttnDownBlock2D"
    ),
    up_block_types=_strs("UpBlock2D", "CrossAttnUpBlock2D", "CrossAttnUpBlock2D"),
    addition_embed_type="text_time",
    addition_time_embed_dim=256,
    projection_class_embeddings_input_dim=2816,
)

SDXL_UNION_CONFIG = ControlNetConfig(unet=SDXL_CONTROLNET_UNET)


def _sinusoidal(dims: int) -> nn.SinusoidalPositionalEncoding:
    """cos-first sinusoidal projection, as the UNet's timestep encodings."""
    return nn.SinusoidalPositionalEncoding(
        dims,
        max_freq=1,
        min_freq=math.exp(-math.log(10000) + 2 * math.log(10000) / dims),
        scale=1.0,
        cos_first=True,
        full_turns=False,
    )


class ConditioningEmbedding(nn.Module):
    """Pixels -> latent-resolution features (three stride-2 steps)."""

    def __init__(self, out_channels: int, in_channels: int, channels: Sequence[int]):
        super().__init__()
        self.conv_in = nn.Conv2d(in_channels, channels[0], 3, padding=1)
        blocks: list[nn.Conv2d] = []
        for c_in, c_out in itertools.pairwise(channels):
            blocks.append(nn.Conv2d(c_in, c_in, 3, padding=1))
            blocks.append(nn.Conv2d(c_in, c_out, 3, stride=2, padding=1))
        self.blocks = blocks
        self.conv_out = nn.Conv2d(channels[-1], out_channels, 3, padding=1)

    def __call__(self, x):
        x = nn.silu(self.conv_in(x))
        for block in self.blocks:
            x = nn.silu(block(x))
        return self.conv_out(x)


class _BatchAxisAttention(nn.Module):
    """Multi-head self-attention over axis 0 of a (B, S, C) tensor.

    Matches torch `nn.MultiheadAttention` with `batch_first=False` fed a
    (B, S, C) tensor: B is the sequence, S the batch.
    """

    def __init__(self, dims: int, num_heads: int):
        super().__init__()
        self.num_heads = num_heads
        self.query_proj = nn.Linear(dims, dims)
        self.key_proj = nn.Linear(dims, dims)
        self.value_proj = nn.Linear(dims, dims)
        self.out_proj = nn.Linear(dims, dims)

    def __call__(self, x):
        b, s, c = x.shape
        h = self.num_heads

        def heads(t):  # (B, S, C) -> (S, H, B, C/H)
            return t.reshape(b, s, h, c // h).transpose(1, 2, 0, 3)

        q = heads(self.query_proj(x))
        k = heads(self.key_proj(x))
        v = heads(self.value_proj(x))
        y = mx.fast.scaled_dot_product_attention(q, k, v, scale=(c // h) ** -0.5)
        y = y.transpose(2, 0, 1, 3).reshape(b, s, c)  # (S,H,B,D) -> (B,S,C)
        return self.out_proj(y)


class _QuickGeluMlp(nn.Module):
    def __init__(self, dims: int):
        super().__init__()
        self.c_fc = nn.Linear(dims, dims * 4)
        self.c_proj = nn.Linear(dims * 4, dims)

    def __call__(self, x):
        x = self.c_fc(x)
        return self.c_proj(x * mx.sigmoid(1.702 * x))


class ResidualAttentionBlock(nn.Module):
    """Pre-norm attention + QuickGELU MLP (the union fusion block)."""

    def __init__(self, dims: int, num_heads: int):
        super().__init__()
        self.attn = _BatchAxisAttention(dims, num_heads)
        self.ln_1 = nn.LayerNorm(dims)
        self.mlp = _QuickGeluMlp(dims)
        self.ln_2 = nn.LayerNorm(dims)

    def __call__(self, x):
        x = x + self.attn(self.ln_1(x))
        return x + self.mlp(self.ln_2(x))


class ControlNet(nn.Module):
    def __init__(self, config: ControlNetConfig = SDXL_UNION_CONFIG):
        super().__init__()
        self.config = config
        u = config.unet
        c0 = u.block_out_channels[0]
        temb = c0 * 4

        self.conv_in = nn.Conv2d(
            u.in_channels, c0, u.conv_in_kernel, padding=(u.conv_in_kernel - 1) // 2
        )
        self.timesteps = _sinusoidal(c0)
        self.time_embedding = TimestepEmbedding(c0, temb)
        assert u.addition_embed_type == "text_time"
        assert u.addition_time_embed_dim is not None
        assert u.projection_class_embeddings_input_dim is not None
        self.add_time_proj = _sinusoidal(u.addition_time_embed_dim)
        self.add_embedding = TimestepEmbedding(
            u.projection_class_embeddings_input_dim, temb
        )

        self.controlnet_cond_embedding = ConditioningEmbedding(
            c0, config.conditioning_channels, config.conditioning_embedding_out_channels
        )

        n_types = config.num_control_type
        if n_types is not None:
            self.task_embedding = mx.zeros((n_types, c0))
            self.transformer_layes = [ResidualAttentionBlock(c0, config.num_trans_head)]
            self.spatial_ch_projs = nn.Linear(c0, c0)
            self.control_type_proj = _sinusoidal(u.addition_time_embed_dim)
            self.control_add_embedding = TimestepEmbedding(
                u.addition_time_embed_dim * n_types, temb
            )

        # Same block construction as UNetModel's down path.
        block_channels = [c0] + list(u.block_out_channels)
        n_blocks = len(u.block_out_channels)
        self.down_blocks = [
            UNetBlock2D(
                in_channels=c_in,
                out_channels=c_out,
                temb_channels=temb,
                num_layers=u.layers_per_block[i],
                transformer_layers_per_block=u.transformer_layers_per_block[i],
                num_attention_heads=u.num_attention_heads[i],
                cross_attention_dim=u.cross_attention_dim[i],
                resnet_groups=u.norm_num_groups,
                add_downsample=(i < n_blocks - 1),
                add_upsample=False,
                add_cross_attention="CrossAttn" in u.down_block_types[i],
            )
            for i, (c_in, c_out) in enumerate(itertools.pairwise(block_channels))
        ]
        last = u.block_out_channels[-1]
        self.mid_blocks = [
            ResnetBlock2D(last, last, temb_channels=temb, groups=u.norm_num_groups),
            Transformer2D(
                in_channels=last,
                model_dims=last,
                num_heads=u.num_attention_heads[-1],
                num_layers=u.transformer_layers_per_block[-1],
                encoder_dims=u.cross_attention_dim[-1],
            ),
            ResnetBlock2D(last, last, temb_channels=temb, groups=u.norm_num_groups),
        ]

        # One 1x1 conv per skip residual: conv_in, each block's resnets, and
        # each downsample.
        skip_channels = [c0]
        for i, c_out in enumerate(u.block_out_channels):
            skip_channels += [c_out] * u.layers_per_block[i]
            if i < n_blocks - 1:
                skip_channels.append(c_out)
        self.controlnet_down_blocks = [nn.Conv2d(c, c, 1) for c in skip_channels]
        self.controlnet_mid_block = nn.Conv2d(last, last, 1)

    @property
    def is_union(self) -> bool:
        return self.config.num_control_type is not None

    def __call__(
        self,
        sample,
        timestep,
        encoder_x,
        text_time,
        conditions: Sequence[Any],
        control_types: Sequence[int] = (),
        conditioning_scale: float | Sequence[float] = 1.0,
    ):
        """Returns (down_residuals: list of 9, mid_residual).

        sample: noisy latents (B, h, w, 4); conditions: images (B, 8h, 8w, 3)
        in [0, 1]; control_types: the union slot of each condition (ignored by
        a dedicated, non-union checkpoint, which takes exactly one condition).
        text_time: (pooled text embedding, time ids), as for the UNet.
        """
        n = len(conditions)
        if n == 0:
            raise ValueError("at least one condition is required")
        scales = (
            [float(conditioning_scale)] * n
            if isinstance(conditioning_scale, (int, float))
            else [float(s) for s in conditioning_scale]
        )
        if len(scales) != n:
            raise ValueError("conditioning_scale must match the number of conditions")

        dtype = sample.dtype
        batch = sample.shape[0]

        temb = self.time_embedding(self.timesteps(timestep).astype(dtype))
        text_emb, time_ids = text_time
        add = self.add_time_proj(time_ids).flatten(1).astype(dtype)
        aug = self.add_embedding(mx.concatenate([text_emb, add], axis=-1))

        x = self.conv_in(sample)

        if self.is_union:
            if len(control_types) != n:
                raise ValueError("control_types must match the number of conditions")
            n_types = cast(int, self.config.num_control_type)
            one_hot = [0.0] * n_types
            for t in control_types:
                one_hot[t] = 1.0
            ctype = mx.broadcast_to(mx.array(one_hot), (batch, n_types))
            ctype_emb = self.control_type_proj(ctype).flatten(1).astype(dtype)
            temb = temb + self.control_add_embedding(ctype_emb)
            temb = temb + aug

            single = n == 1
            embedded, tokens = [], []
            for cond, t, s in zip(conditions, control_types, scales):
                feat = self.controlnet_cond_embedding(cond.astype(dtype))
                tok = feat.mean(axis=(1, 2)) + self.task_embedding[t]
                if not single:
                    feat, tok = feat * s, tok * s
                embedded.append(feat)
                tokens.append(tok[:, None, :])
            tokens.append(x.mean(axis=(1, 2))[:, None, :])
            seq = mx.concatenate(tokens, axis=1)
            for layer in self.transformer_layes:
                seq = layer(seq)
            fuser = mx.zeros_like(x)
            for idx, (feat, s) in enumerate(zip(embedded, scales)):
                alpha = self.spatial_ch_projs(seq[:, idx])[:, None, None, :]
                fuser = fuser + feat + (alpha if single else alpha * s)
            x = x + fuser
        else:
            if n != 1:
                raise ValueError("a non-union ControlNet takes exactly one condition")
            temb = temb + aug
            x = x + self.controlnet_cond_embedding(conditions[0].astype(dtype))

        residuals = [x]
        for block in self.down_blocks:
            x, res = block(x, encoder_x=encoder_x, temb=temb)
            residuals.extend(res)
        x = self.mid_blocks[0](x, temb)
        x = self.mid_blocks[1](x, encoder_x, None, None)
        x = self.mid_blocks[2](x, temb)

        down = [conv(r) for conv, r in zip(self.controlnet_down_blocks, residuals)]
        mid = self.controlnet_mid_block(x)
        if n == 1:
            down = [r * scales[0] for r in down]
            mid = mid * scales[0]
        return down, mid


@dataclass
class ControlSpec:
    """A ControlNet attached to a sampling run.

    conditions: images (1, H, W, 3) in [0, 1] at full pixel resolution, one
    per entry of control_types. The ControlNet runs only for steps whose
    position i / total falls in [start, end); outside that window the UNet
    runs alone and the ControlNet pass is skipped.

    fade ramps the scale down over the steps of a run: the scale is multiplied
    by max(0, 1 - fade * i / (steps - 1)). 0 keeps it constant, 1 reaches zero
    at the last step, 2 reaches zero at half the steps and stays there. A step
    whose factor is 0 skips the ControlNet pass. With the log-even schedule,
    linear in step is linear in log sigma.

    net may be None while a request is prepared; sampling needs it set.
    """

    net: ControlNet | None
    conditions: Sequence[Any]
    control_types: Sequence[int]
    scale: float | Sequence[float] = 1.0
    start: float = 0.0
    end: float = 1.0
    fade: float = 0.0

    def __post_init__(self) -> None:
        if len(self.conditions) != len(self.control_types):
            raise ValueError("conditions and control_types must have equal length")
        if not 0.0 <= self.start <= self.end <= 1.0:
            raise ValueError("control window needs 0 <= start <= end <= 1")
        if self.fade < 0.0:
            raise ValueError("fade must be >= 0")

    def factor(self, step_index: int, total_steps: int) -> float:
        """Scale multiplier at a step: 1 at the first, falling by `fade` per run."""
        if total_steps <= 1:
            return 1.0
        return max(0.0, 1.0 - self.fade * step_index / (total_steps - 1))

    def scale_at(self, step_index: int, total_steps: int) -> float | list[float]:
        f = self.factor(step_index, total_steps)
        if isinstance(self.scale, (int, float)):
            return float(self.scale) * f
        return [float(s) * f for s in self.scale]

    def active(self, step_index: int, total_steps: int) -> bool:
        in_window = self.start <= step_index / total_steps < self.end
        return in_window and self.factor(step_index, total_steps) > 0.0

    def check_shape(self, latent_shape: Sequence[int]) -> None:
        """Conditions must be 8x the latent size (pixels vs latent grid)."""
        for cond in self.conditions:
            if (
                cond.shape[1] != latent_shape[1] * 8
                or cond.shape[2] != latent_shape[2] * 8
            ):
                raise ValueError(
                    f"condition {tuple(cond.shape)} does not match latent "
                    f"{tuple(latent_shape)} (expected 8x)"
                )


# --- weights ---------------------------------------------------------------


def map_controlnet_weights(key: str, value):
    """diffusers ControlNet key/tensor -> MLX (key, tensor) pairs."""
    if key.startswith("transformer_layes.") and ".attn.in_proj_" in key:
        prefix, kind = key.split(".attn.in_proj_")  # kind: weight | bias
        q, k, v = mx.split(value, 3, axis=0)
        return [
            (f"{prefix}.attn.{name}.{kind}", part)
            for name, part in (("query_proj", q), ("key_proj", k), ("value_proj", v))
        ]
    return map_unet_weights(key, value)


def download_controlnet_weights(allow_network: bool = True) -> Path:
    """The pinned weight file in the shared Hugging Face cache (the support
    asset `controlnet`), downloaded once when the network is allowed."""
    return ensure_asset(CONTROLNET_SPEC, allow_network)


def load_controlnet(
    weights: Path | str | None = None,
    config: ControlNetConfig = SDXL_UNION_CONFIG,
    dtype=mx.float16,
    expected_numel: int | None = CONTROLNET_UNION_NUMEL,
) -> ControlNet:
    """Build the module and map the weights in, still lazy (mmap-backed).

    Raises ControlNetError on any unmatched or mis-shaped key, or when the
    source element count differs from `expected_numel` (None skips that
    check, for non-ProMax checkpoints).
    """
    path = Path(weights) if weights is not None else download_controlnet_weights()
    tensors = cast("dict[str, mx.array]", mx.load(str(path)))

    if expected_numel is not None:
        got = sum(int(v.size) for v in tensors.values())
        if got != expected_numel:
            raise ControlNetError(
                f"numel conserved source->mlx failed: got {got:,}, expected {expected_numel:,}"
            )

    pairs: list[tuple[str, mx.array]] = []
    for key, value in tensors.items():
        pairs.extend(map_controlnet_weights(key, value.astype(dtype)))
    del tensors

    model = ControlNet(config)
    flat = cast("list[tuple[str, mx.array]]", tree_flatten(model.parameters()))
    expected = {k: v.shape for k, v in flat}
    mapped = {k: v.shape for k, v in pairs}
    missing = sorted(set(expected) - set(mapped))
    unmatched = sorted(set(mapped) - set(expected))
    bad_shape = sorted(
        k for k in set(expected) & set(mapped) if expected[k] != mapped[k]
    )
    if missing or unmatched or bad_shape:
        raise ControlNetError(
            f"weights do not match the module: {len(missing)} missing "
            f"{missing[:3]}, {len(unmatched)} unmatched {unmatched[:3]}, "
            f"{len(bad_shape)} mis-shaped {bad_shape[:3]}"
        )

    model.update(tree_unflatten(pairs))
    return model
