"""TAESD decoder for SDXL latents in MLX — cheap partial-latent previews.

Preview-path semantics:

- The preview decoder is fed the sampler's x0 straight into the decoder net:
  no vae_scale/vae_shift is applied (the preview domain is scale=1 /
  shift=0). The net operates on the 0.13025-scaled sampler latent domain,
  i.e. the same latents the lcm loop already runs in (the composite encode
  output std 0.7451 == torch-diffusers posterior mode x 0.13025;
  taesdxl_encoder round-trip std 0.746 — same domain).
- The raw net output is the image in the [0, 1] convention once mapped by
  `(decode_out + 1) / 2`; since the net output already sits in that range,
  the preview is simply `clip(net(x0), 0, 1)` — no extra scaling anywhere.
  Feeding x0 * 0.13025 (the full-VAE convention) yields a near-flat gray
  image (probed output std 0.082-0.110) — documented trap.
- The decoder net (latent_channels=4) is the plain (no group-norm) net:
  Clamp -> conv(4,64)+ReLU -> 3x Block -> up2 -> conv(64,64,bias=False) ->
  3x Block -> up2 -> conv(bias=False) -> 3x Block -> up2 -> conv(bias=False)
  -> Block -> conv(64,3). Block = conv-relu-conv-relu-conv + identity skip,
  ReLU-fused. `nn.Upsample(scale_factor=2)` is nearest-neighbor ==
  `upsample_nearest2`.

Weights: the production source is the HF-published `madebyollin/taesdxl`
`taesdxl_decoder.safetensors` (Sequential-index key layout, 67 keys —
`mx.load` reads it directly, no torch), resolved through models.assets
with a sha256 pin.
"""

from __future__ import annotations

from pathlib import Path
from typing import cast

import mlx.core as mx
import numpy as np
from mlx import nn

# Sequential indices of the ten Block modules and the three bias-free
# inter-stage convs in the published decoder key layout.
BLOCK_INDICES = (3, 4, 5, 8, 9, 10, 13, 14, 15, 18)
MID_INDICES = (7, 12, 17)
TAIL_INDEX = 19


def _sequential_key_map() -> dict[str, str]:
    """MLX net param <- published Sequential key (validated map)."""
    m = {"head.weight": "1.weight", "head.bias": "1.bias"}
    for i, block_n in enumerate(BLOCK_INDICES):
        for j, sub in enumerate((0, 2, 4)):
            m[f"b{i}.conv{j}.weight"] = f"{block_n}.conv.{sub}.weight"
            m[f"b{i}.conv{j}.bias"] = f"{block_n}.conv.{sub}.bias"
    for i, mid_n in enumerate(MID_INDICES):
        m[f"mid{i}.weight"] = f"{mid_n}.weight"
    m["tail.weight"] = f"{TAIL_INDEX}.weight"
    m["tail.bias"] = f"{TAIL_INDEX}.bias"
    return m


def _clamp(x: mx.array) -> mx.array:
    """Clamp: tanh(x/3) * 3 (first op inside the decoder)."""
    return mx.tanh(x / 3.0) * 3.0


def upsample_nearest2(x: mx.array) -> mx.array:
    """torch nn.Upsample(scale_factor=2) default mode == nearest."""
    b, h, w, c = x.shape
    y = mx.broadcast_to(x[:, :, None, :, None, :], (b, h, 2, w, 2, c))
    return y.reshape(b, h * 2, w * 2, c)


class TaesdBlock(nn.Module):
    """Decoder Block(64, 64): conv-relu-conv-relu-conv + identity skip, ReLU-fused."""

    def __init__(self):
        super().__init__()
        self.conv0 = nn.Conv2d(64, 64, 3, 1, 1)
        self.conv1 = nn.Conv2d(64, 64, 3, 1, 1)
        self.conv2 = nn.Conv2d(64, 64, 3, 1, 1)

    def __call__(self, x: mx.array) -> mx.array:
        h = nn.relu(self.conv0(x))
        h = nn.relu(self.conv1(h))
        h = self.conv2(h)
        return nn.relu(h + x)


class TaesdDecoderNet(nn.Module):
    """TAESD decoder (latent_channels=4) in MLX NHWC."""

    def __init__(self):
        super().__init__()
        self.head = nn.Conv2d(4, 64, 3, 1, 1)
        self.b0, self.b1, self.b2 = TaesdBlock(), TaesdBlock(), TaesdBlock()
        self.mid0 = nn.Conv2d(64, 64, 3, 1, 1, bias=False)
        self.b3, self.b4, self.b5 = TaesdBlock(), TaesdBlock(), TaesdBlock()
        self.mid1 = nn.Conv2d(64, 64, 3, 1, 1, bias=False)
        self.b6, self.b7, self.b8 = TaesdBlock(), TaesdBlock(), TaesdBlock()
        self.mid2 = nn.Conv2d(64, 64, 3, 1, 1, bias=False)
        self.b9 = TaesdBlock()
        self.tail = nn.Conv2d(64, 3, 3, 1, 1)

    def __call__(self, z: mx.array) -> mx.array:
        """z: (B, h, w, 4) scaled-domain latent; returns ~[0, 1] RGB NHWC."""
        z = _clamp(z)  # Clamp is Sequential index 0: BEFORE the head conv
        x = self.head(z)
        x = nn.relu(x)
        x = self.b0(x)
        x = self.b1(x)
        x = self.b2(x)
        x = self.mid0(upsample_nearest2(x))
        x = self.b3(x)
        x = self.b4(x)
        x = self.b5(x)
        x = self.mid1(upsample_nearest2(x))
        x = self.b6(x)
        x = self.b7(x)
        x = self.b8(x)
        x = self.mid2(upsample_nearest2(x))
        x = self.b9(x)
        return self.tail(x)


def load_decoder_safetensors(path: Path, dtype=mx.float16) -> TaesdDecoderNet:
    """Load the net from the HF `taesdxl_decoder.safetensors` (no torch).

    The published file carries the Sequential-index keys; the validated
    key map translates them into the net's MLX parameter layout.
    """
    raw = cast(dict[str, mx.array], mx.load(str(path)))
    kmap = _sequential_key_map()
    missing = [dst for dst in kmap if kmap[dst] not in raw]
    if missing:
        raise KeyError(f"missing keys in {path}: {missing}")
    nested: dict = {}
    for dst, src in kmap.items():
        parts = dst.split(".")
        d = nested
        for p in parts[:-1]:
            d = d.setdefault(p, {})
        value = raw[src]
        if value.ndim == 4:  # torch conv (o,i,kh,kw) -> MLX (o,kh,kw,i)
            value = value.transpose(0, 2, 3, 1)
        d[parts[-1]] = value.astype(dtype)
    net = TaesdDecoderNet()
    net.update(nested)
    mx.eval(net.parameters())
    return net


class TaesdPreviewer:
    """Per-step preview hook: x0 (sampler latent domain) -> [0, 1] image."""

    def __init__(self, weights_path: Path, dtype=mx.float16):
        self.net = load_decoder_safetensors(weights_path, dtype)
        self.dtype = dtype

    def decode(self, x0: mx.array) -> mx.array:
        """x0: (1, h, w, 4) scaled-domain latent; returns [0, 1] NHWC image.

        The preview consumes the sampler's scaled x0 DIRECTLY (preview-path
        vae_scale=1.0 / vae_shift=0.0); the output is the raw net result
        clipped to [0, 1] — the `(decode_out + 1) / 2` image mapping.
        """
        return mx.clip(self.net(x0.astype(self.dtype)), 0, 1)


def to_uint8_pixels(arr01: mx.array) -> np.ndarray:
    """(H, W, 3) float [0,1] -> uint8 pixels (the [0,1] saver rule: no remap).

    Accepts a batched (1, H, W, 3) array and drops the batch dim.
    """
    x = mx.clip(arr01, 0, 1) * 255.0
    if x.ndim == 4:
        x = x[0]
    return np.asarray(x.astype(mx.uint8))
