"""ViTMatte-S on MLX: image + trimap -> alpha.

A port of the Hugging Face `VitMatteForImageMatting` (ViTDet-S backbone with
windowed and global attention, decomposed relative position embeddings and
residual bottleneck blocks; a convolutional detail-capture decoder). It reads
the published safetensors directly through a key map, with no conversion
step. Batch normalization is folded into the preceding convolutions at load
time, so inference runs convolutions only.

Layout is channels-last (MLX); the input is the normalized RGB image with the
trimap as a fourth channel, padded at the bottom and right to a multiple of 32.
Position tables that depend on the image size (absolute embeddings, relative
position embeddings of the global blocks) are resampled with fixed linear
operators built once per size.
"""

from __future__ import annotations

import math
from functools import lru_cache
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx import nn
from PIL import Image

from .geometry import mask_crop_box, resize_alpha
from .trimap import band_width, build_trimap

HIDDEN = 384
HEADS = 6
HEAD_DIM = HIDDEN // HEADS
DEPTH = 12
PATCH = 16
WINDOW = 14
# Blocks with global attention also carry the residual bottleneck.
GLOBAL_BLOCKS = (2, 5, 8, 11)
# The global blocks' relative position tables span the 512 px training grid.
GLOBAL_REL_ROWS = 2 * (512 // PATCH) - 1
SIZE_DIVISIBILITY = 32
CONV_CHANNELS = (4, 48, 96, 192)
FUSION_CHANNELS = (HIDDEN, 256, 128, 64, 32)
LAYER_NORM_EPS = 1e-6
BATCH_NORM_EPS = 1e-5


@lru_cache(maxsize=16)
def _linear_resample(src: int, dst: int) -> np.ndarray:
    """(dst, src) operator for 1-D linear resampling, half-pixel centres."""
    matrix = np.zeros((dst, src), dtype=np.float32)
    scale = src / dst
    for i in range(dst):
        real = max((i + 0.5) * scale - 0.5, 0.0)
        i0 = min(math.floor(real), src - 1)
        i1 = min(i0 + 1, src - 1)
        frac = real - i0
        matrix[i, i0] += 1.0 - frac
        matrix[i, i1] += frac
    return matrix


@lru_cache(maxsize=16)
def _cubic_resample(src: int, dst: int) -> np.ndarray:
    """(dst, src) operator for 1-D bicubic resampling (A = -0.75), half-pixel centres."""
    a = -0.75
    matrix = np.zeros((dst, src), dtype=np.float32)
    scale = src / dst
    for i in range(dst):
        real = (i + 0.5) * scale - 0.5
        base = math.floor(real)
        t = real - base
        weights = (
            ((a * (t + 1) - 5 * a) * (t + 1) + 8 * a) * (t + 1) - 4 * a,
            ((a + 2) * t - (a + 3)) * t * t + 1,
            ((a + 2) * (1 - t) - (a + 3)) * (1 - t) * (1 - t) + 1,
            ((a * (2 - t) - 5 * a) * (2 - t) + 8 * a) * (2 - t) - 4 * a,
        )
        for tap, weight in enumerate(weights):
            matrix[i, min(max(base - 1 + tap, 0), src - 1)] += weight
    return matrix


@lru_cache(maxsize=16)
def _relative_index(size: int) -> np.ndarray:
    """(size, size) row index into a `2 * size - 1` table: i - j + size - 1."""
    coords = np.arange(size)
    return coords[:, None] - coords[None, :] + (size - 1)


def _relative_table(table: mx.array, size: int) -> mx.array:
    """(size, size, head_dim) relative embeddings for a square `size` grid."""
    needed = 2 * size - 1
    if table.shape[0] != needed:
        table = mx.array(_linear_resample(table.shape[0], needed)) @ table
    return table[mx.array(_relative_index(size))]


class Attention(nn.Module):
    """Multi-head self-attention with decomposed relative position bias."""

    def __init__(self, rel_rows: int) -> None:
        super().__init__()
        self.qkv = nn.Linear(HIDDEN, HIDDEN * 3)
        self.proj = nn.Linear(HIDDEN, HIDDEN)
        self.rel_pos_h = mx.zeros((rel_rows, HEAD_DIM))
        self.rel_pos_w = mx.zeros((rel_rows, HEAD_DIM))

    def __call__(self, x: mx.array) -> mx.array:
        batch, height, width, _ = x.shape
        tokens = height * width
        qkv = self.qkv(x).reshape(batch, tokens, 3, HEADS, HEAD_DIM)
        q, k, v = (qkv[:, :, i].transpose(0, 2, 1, 3) for i in range(3))
        grid = q.reshape(batch, HEADS, height, width, HEAD_DIM)
        rel_h = mx.einsum(
            "bnhwc,hkc->bnhwk", grid, _relative_table(self.rel_pos_h, height)
        )
        rel_w = mx.einsum(
            "bnhwc,wkc->bnhwk", grid, _relative_table(self.rel_pos_w, width)
        )
        bias = (rel_h[..., :, None] + rel_w[..., None, :]).reshape(
            batch, HEADS, tokens, tokens
        )
        out = mx.fast.scaled_dot_product_attention(
            q, k, v, scale=HEAD_DIM**-0.5, mask=bias
        )
        out = out.transpose(0, 2, 1, 3).reshape(batch, height, width, HIDDEN)
        return self.proj(out)


class Mlp(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.fc1 = nn.Linear(HIDDEN, HIDDEN * 4)
        self.fc2 = nn.Linear(HIDDEN * 4, HIDDEN)

    def __call__(self, x: mx.array) -> mx.array:
        return self.fc2(nn.gelu(self.fc1(x)))


class Residual(nn.Module):
    """Bottleneck block (1x1, 3x3, 1x1) with channel layer norms, no last activation."""

    def __init__(self) -> None:
        super().__init__()
        mid = HIDDEN // 2
        self.conv1 = nn.Conv2d(HIDDEN, mid, 1, bias=False)
        self.norm1 = nn.LayerNorm(mid, eps=LAYER_NORM_EPS)
        self.conv2 = nn.Conv2d(mid, mid, 3, padding=1, bias=False)
        self.norm2 = nn.LayerNorm(mid, eps=LAYER_NORM_EPS)
        self.conv3 = nn.Conv2d(mid, HIDDEN, 1, bias=False)
        self.norm3 = nn.LayerNorm(HIDDEN, eps=LAYER_NORM_EPS)

    def __call__(self, x: mx.array) -> mx.array:
        out = nn.gelu(self.norm1(self.conv1(x)))
        out = nn.gelu(self.norm2(self.conv2(out)))
        return x + self.norm3(self.conv3(out))


def _window_partition(x: mx.array) -> tuple[mx.array, tuple[int, int]]:
    batch, height, width, channels = x.shape
    pad_h, pad_w = (-height) % WINDOW, (-width) % WINDOW
    x = mx.pad(x, [(0, 0), (0, pad_h), (0, pad_w), (0, 0)])
    n_h, n_w = (height + pad_h) // WINDOW, (width + pad_w) // WINDOW
    x = x.reshape(batch, n_h, WINDOW, n_w, WINDOW, channels)
    return x.transpose(0, 1, 3, 2, 4, 5).reshape(-1, WINDOW, WINDOW, channels), (
        height + pad_h,
        width + pad_w,
    )


def _window_unpartition(
    windows: mx.array, padded: tuple[int, int], size: tuple[int, int]
) -> mx.array:
    padded_h, padded_w = padded
    n_h, n_w = padded_h // WINDOW, padded_w // WINDOW
    batch = windows.shape[0] // (n_h * n_w)
    x = windows.reshape(batch, n_h, n_w, WINDOW, WINDOW, -1)
    x = x.transpose(0, 1, 3, 2, 4, 5).reshape(batch, padded_h, padded_w, -1)
    return x[:, : size[0], : size[1]]


class Layer(nn.Module):
    """One transformer block: windowed or global attention, MLP, optional residual."""

    def __init__(self, index: int) -> None:
        super().__init__()
        self.windowed = index not in GLOBAL_BLOCKS
        self.norm1 = nn.LayerNorm(HIDDEN, eps=LAYER_NORM_EPS)
        self.attention = Attention(2 * WINDOW - 1 if self.windowed else GLOBAL_REL_ROWS)
        self.norm2 = nn.LayerNorm(HIDDEN, eps=LAYER_NORM_EPS)
        self.mlp = Mlp()
        if not self.windowed:
            self.residual = Residual()

    def __call__(self, x: mx.array) -> mx.array:
        shortcut = x
        h = self.norm1(x)
        if self.windowed:
            size = (h.shape[1], h.shape[2])
            h, padded = _window_partition(h)
            h = _window_unpartition(self.attention(h), padded, size)
        else:
            h = self.attention(h)
        x = shortcut + h
        x = x + self.mlp(self.norm2(x))
        return x if self.windowed else self.residual(x)


class Embeddings(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.projection = nn.Conv2d(4, HIDDEN, PATCH, stride=PATCH)
        self.position_embeddings = mx.zeros((1, 14 * 14 + 1, HIDDEN))

    def __call__(self, x: mx.array) -> mx.array:
        x = self.projection(x)
        height, width = x.shape[1], x.shape[2]
        grid = self.position_embeddings[0, 1:].reshape(14, 14, HIDDEN)
        grid = mx.einsum("hy,yxc->hxc", mx.array(_cubic_resample(14, height)), grid)
        grid = mx.einsum("wx,hxc->hwc", mx.array(_cubic_resample(14, width)), grid)
        return x + grid[None]


class Backbone(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.embeddings = Embeddings()
        self.layer = [Layer(i) for i in range(DEPTH)]

    def __call__(self, x: mx.array) -> mx.array:
        x = self.embeddings(x)
        for layer in self.layer:
            x = layer(x)
        return x


def _upsample2(x: mx.array) -> mx.array:
    return nn.Upsample(scale_factor=2.0, mode="linear", align_corners=False)(x)


class Decoder(nn.Module):
    """Detail-capture decoder: a conv stream fused with the backbone features."""

    def __init__(self) -> None:
        super().__init__()
        self.stream = [
            nn.Conv2d(CONV_CHANNELS[i], CONV_CHANNELS[i + 1], 3, stride=2, padding=1)
            for i in range(3)
        ]
        self.fusion = [
            nn.Conv2d(
                FUSION_CHANNELS[i] + CONV_CHANNELS[-(i + 1)],
                FUSION_CHANNELS[i + 1],
                3,
                padding=1,
            )
            for i in range(4)
        ]
        self.head_conv = nn.Conv2d(FUSION_CHANNELS[-1], 16, 3, padding=1)
        self.head_out = nn.Conv2d(16, 1, 1)

    def __call__(self, features: mx.array, pixels: mx.array) -> mx.array:
        detail = [pixels]
        for conv in self.stream:
            detail.append(nn.relu(conv(detail[-1])))
        for i, conv in enumerate(self.fusion):
            skip = detail[len(self.fusion) - 1 - i]
            features = nn.relu(
                conv(mx.concatenate([skip, _upsample2(features)], axis=-1))
            )
        return mx.sigmoid(self.head_out(nn.relu(self.head_conv(features))))


def _fold(
    conv: str, norm: str, weights: dict[str, mx.array], has_bias: bool
) -> tuple[mx.array, mx.array]:
    """Convolution weight/bias with the batch norm that follows it folded in."""
    scale = weights[f"{norm}.weight"] * mx.rsqrt(
        weights[f"{norm}.running_var"] + BATCH_NORM_EPS
    )
    kernel = weights[f"{conv}.weight"] * scale[:, None, None, None]
    bias = weights[f"{norm}.bias"] - weights[f"{norm}.running_mean"] * scale
    if has_bias:
        bias = bias + weights[f"{conv}.bias"] * scale
    return kernel, bias


def _channels_last(kernel: mx.array) -> mx.array:
    return kernel.transpose(0, 2, 3, 1)


def _map_weights(raw: dict[str, mx.array]) -> list[tuple[str, mx.array]]:
    """Published checkpoint keys -> this module's parameter names."""
    out: list[tuple[str, mx.array]] = []
    for key, value in raw.items():
        if key.startswith("backbone."):
            name = key.replace("encoder.", "", 1)
            out.append((name, _channels_last(value) if value.ndim == 4 else value))
    for i in range(3):
        base = f"decoder.convstream.convs.{i}"
        kernel, bias = _fold(f"{base}.conv", f"{base}.batch_norm", raw, False)
        out += [
            (f"decoder.stream.{i}.weight", _channels_last(kernel)),
            (f"decoder.stream.{i}.bias", bias),
        ]
    for i in range(4):
        base = f"decoder.fusion_blocks.{i}.conv"
        kernel, bias = _fold(f"{base}.conv", f"{base}.batch_norm", raw, False)
        out += [
            (f"decoder.fusion.{i}.weight", _channels_last(kernel)),
            (f"decoder.fusion.{i}.bias", bias),
        ]
    head = "decoder.matting_head.matting_convs"
    kernel, bias = _fold(f"{head}.0", f"{head}.1", raw, True)
    out += [
        ("decoder.head_conv.weight", _channels_last(kernel)),
        ("decoder.head_conv.bias", bias),
        ("decoder.head_out.weight", _channels_last(raw[f"{head}.3.weight"])),
        ("decoder.head_out.bias", raw[f"{head}.3.bias"]),
    ]
    return out


class ViTMatte(nn.Module):
    """ViTMatte-S: normalized image + trimap (N, H, W, 4) -> alpha (N, H, W, 1)."""

    def __init__(self) -> None:
        super().__init__()
        self.backbone = Backbone()
        self.decoder = Decoder()

    def __call__(self, pixels: mx.array) -> mx.array:
        return self.decoder(self.backbone(pixels), pixels)

    @classmethod
    def from_file(cls, path: Path) -> ViTMatte:
        """Load the published safetensors and fold batch norm."""
        model = cls()
        raw = mx.load(str(path))
        if not isinstance(raw, dict):
            raise TypeError(f"{path} is not a safetensors file")
        model.load_weights(_map_weights(raw))
        mx.eval(model.parameters())
        return model

    def matte(self, image: np.ndarray, trimap: np.ndarray) -> np.ndarray:
        """Alpha for an RGB image (H, W, 3, uint8) and trimap (H, W) in [0, 1].

        Trimap values: 0 known background, 0.5 unknown, 1 known foreground.
        Returns float32 (H, W) in [0, 1].
        """
        height, width = trimap.shape
        pad_h = (-height) % SIZE_DIVISIBILITY
        pad_w = (-width) % SIZE_DIVISIBILITY
        pixels = np.concatenate(
            [
                (image.astype(np.float32) / 255.0 - 0.5) / 0.5,
                trimap.astype(np.float32)[..., None],
            ],
            axis=-1,
        )
        pixels = np.pad(pixels, ((0, pad_h), (0, pad_w), (0, 0)))
        alpha = self(mx.array(pixels[None]))
        return np.clip(
            np.array(alpha[0, :height, :width, 0], dtype=np.float32), 0.0, 1.0
        )


# Longest side (px) of the crop fed to the model.
MATTE_MAX_SIDE = 1024


class TrimapMatter:
    """Matting for a binary selection: the crop around it, a trimap, ViTMatte.

    Only the box around the selection, grown by the unknown band, is matted;
    alpha is 0 outside it and 1 in the known foreground.
    """

    def __init__(self, model: ViTMatte) -> None:
        self._model = model

    def alpha(self, image: Image.Image, binary: np.ndarray) -> np.ndarray:
        height, width = binary.shape
        out = np.zeros((height, width), dtype=np.float32)
        if not (binary > 0.5).any():
            return out
        # The band follows the selection's own size, capped like the crop.
        _x, _y, w0, h0 = mask_crop_box(binary, padding=0)
        band = band_width(
            round(max(w0, h0) * min(1.0, MATTE_MAX_SIDE / max(w0, h0))), MATTE_MAX_SIDE
        )
        x, y, w, h = mask_crop_box(binary, padding=band)
        scale = min(1.0, MATTE_MAX_SIDE / max(w, h))
        size = (max(round(w * scale), 1), max(round(h * scale), 1))

        rgb = image.convert("RGB").crop((x, y, x + w, y + h))
        mask = Image.fromarray(
            (binary[y : y + h, x : x + w] > 0.5).astype(np.uint8) * 255
        )
        if size != (w, h):
            rgb = rgb.resize(size, Image.Resampling.LANCZOS)
            mask = mask.resize(size, Image.Resampling.BILINEAR)
        selection = np.asarray(mask) > 127
        trimap = build_trimap(selection, band)
        alpha = self._model.matte(np.asarray(rgb), trimap)
        alpha[trimap == 0.0] = 0.0
        alpha[trimap == 1.0] = 1.0
        out[y : y + h, x : x + w] = resize_alpha(alpha, w, h)
        return out
