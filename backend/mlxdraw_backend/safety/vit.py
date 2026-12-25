"""MLX port of the NSFW detector network (ViT-tiny, 384 px input, 2 classes).

Input is an already resized (384, 384, 3) float image in [0, 1]; resizing is
the caller's job (@doc docs/backend/sfw-screening.md). The logit order is
["NSFW", "SFW"].
"""

from __future__ import annotations

from typing import cast

import mlx.core as mx
from mlx import nn

SIZE = 384
DIM, HEADS, DEPTH, PATCH = 192, 3, 12, 16


class Attention(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.qkv = nn.Linear(DIM, DIM * 3)
        self.proj = nn.Linear(DIM, DIM)

    def __call__(self, x: mx.array) -> mx.array:
        b, n, _ = x.shape
        q, k, v = mx.split(self.qkv(x).reshape(b, n, 3 * HEADS, DIM // HEADS), 3, axis=2)
        q, k, v = (t.transpose(0, 2, 1, 3) for t in (q, k, v))
        o = mx.fast.scaled_dot_product_attention(q, k, v, scale=(DIM // HEADS) ** -0.5)
        return self.proj(o.transpose(0, 2, 1, 3).reshape(b, n, DIM))


class Mlp(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.fc1 = nn.Linear(DIM, DIM * 4)
        self.fc2 = nn.Linear(DIM * 4, DIM)

    def __call__(self, x: mx.array) -> mx.array:
        return self.fc2(nn.gelu(self.fc1(x)))


class Block(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.norm1 = nn.LayerNorm(DIM, eps=1e-6)
        self.attn = Attention()
        self.norm2 = nn.LayerNorm(DIM, eps=1e-6)
        self.mlp = Mlp()

    def __call__(self, x: mx.array) -> mx.array:
        x = x + self.attn(self.norm1(x))
        return x + self.mlp(self.norm2(x))


class PatchEmbed(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.proj = nn.Conv2d(3, DIM, PATCH, stride=PATCH)


class NsfwDetector(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.cls_token = mx.zeros((1, 1, DIM))
        self.pos_embed = mx.zeros((1, 1 + (SIZE // PATCH) ** 2, DIM))
        self.patch_embed = PatchEmbed()
        self.blocks = [Block() for _ in range(DEPTH)]
        self.norm = nn.LayerNorm(DIM, eps=1e-6)
        self.head = nn.Linear(DIM, 2)

    def __call__(self, x: mx.array) -> mx.array:
        """(B, 384, 384, 3) in [0, 1] -> (B, 2) logits [NSFW, SFW]."""
        x = (x - 0.5) / 0.5
        x = self.patch_embed.proj(x)
        b = x.shape[0]
        x = x.reshape(b, -1, DIM)
        x = mx.concatenate([mx.broadcast_to(self.cls_token, (b, 1, DIM)), x], axis=1)
        x = x + self.pos_embed
        for blk in self.blocks:
            x = blk(x)
        return self.head(self.norm(x)[:, 0])


def load_detector_network(path: str, dtype: mx.Dtype = mx.float16) -> NsfwDetector:
    """Build the network from the published safetensors file."""
    weights = cast(dict[str, mx.array], mx.load(path))
    w = weights["patch_embed.proj.weight"]  # (O, I, kh, kw) -> (O, kh, kw, I)
    weights["patch_embed.proj.weight"] = w.transpose(0, 2, 3, 1)
    model = NsfwDetector()
    model.load_weights(list(weights.items()), strict=True)
    model.set_dtype(dtype)
    mx.eval(model.parameters())
    return model
