"""Big-LaMa (FFCResNetGenerator, Big-LaMa configuration) in MLX, NHWC, fp32.

The network of advimman/lama, written from its architecture. The weights are
`mlx-community/LaMa-fp32`, already in NHWC layout: convolutions are
(O, kH, kW, I) and transposed convolutions (O, kH, kW, I). The network only
works in fp32: half precision breaks the fast Fourier convolutions, and
bf16 tints large fills (@doc docs/backend/inpainting.md#the-model).

Input: (B, H, W, 4) = concat[rgb * (1 - hole), hole], with H and W multiples
of 8. Output: (B, H, W, 3) RGB in [0, 1] (sigmoid).
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import mlx.core as mx
import numpy as np

# Number of residual FFC blocks of Big-LaMa (model.5 .. model.22).
_FIRST_BLOCK, _END_BLOCK = 5, 23
# Share of channels in the global (spectral) branch after the third downsample.
_GLOBAL_RATIO = 0.75


def load_weights(path: Path) -> dict[str, mx.array]:
    """The weight file as a dict; refuses anything but fp32 tensors."""
    raw = mx.load(str(path))
    if not isinstance(raw, dict):
        raise TypeError(f"unexpected weight file layout: {path}")
    bad = [k for k, v in raw.items() if v.dtype != mx.float32]
    if bad:
        raise ValueError(f"LaMa needs fp32 weights; non-fp32 tensors: {bad[:5]}")
    return raw


_reflect_index_cache: dict[tuple[int, int], mx.array] = {}


def _reflect_pad(x: mx.array, p: int) -> mx.array:
    """Reflect padding over H and W without repeating the edge (ReflectionPad2d)."""
    if p == 0:
        return x

    def index(n: int) -> mx.array:
        key = (n, p)
        if key not in _reflect_index_cache:
            i = np.concatenate(
                [np.arange(p, 0, -1), np.arange(n), np.arange(n - 2, n - 2 - p, -1)]
            )
            _reflect_index_cache[key] = mx.array(i.astype(np.int32))
        return _reflect_index_cache[key]

    x = mx.take(x, index(x.shape[1]), axis=1)
    return mx.take(x, index(x.shape[2]), axis=2)


class LaMa:
    """The Big-LaMa generator over a loaded weight dict.

    `on_stage` is called with each stage's output during a forward pass; the
    service evaluates there, which keeps the peak memory under 2 GB at one
    megapixel instead of about 3 GB as one graph.
    """

    def __init__(self, weights: dict[str, mx.array]):
        self._w = weights

    def _bn(self, x: mx.array, p: str, eps: float = 1e-5) -> mx.array:
        w = self._w
        scale = w[p + ".weight"] * mx.rsqrt(w[p + ".running_var"] + eps)
        return (x - w[p + ".running_mean"]) * scale + w[p + ".bias"]

    def _conv(self, x: mx.array, key: str, stride: int = 1) -> mx.array:
        return mx.conv2d(x, self._w[key], stride=stride)

    def _fourier_unit(self, x: mx.array, p: str) -> mx.array:
        b, h, w, c = x.shape
        ft = mx.fft.rfftn(x, axes=(1, 2), norm="ortho")
        wf = ft.shape[2]
        # Channels interleave as c0 real, c0 imaginary, c1 real, ...
        inter = mx.stack([ft.real, ft.imag], axis=-1).reshape(b, h, wf, 2 * c)
        y = mx.maximum(self._bn(self._conv(inter, p + ".conv_layer.weight"), p + ".bn"), 0)
        y = y.reshape(b, h, wf, c, 2)
        spectrum = y[..., 0] + 1j * y[..., 1]
        return mx.fft.irfftn(spectrum, s=(h, w), axes=(1, 2), norm="ortho")

    def _spectral(self, xg: mx.array, p: str) -> mx.array:
        x = mx.maximum(self._bn(self._conv(xg, p + ".conv1.0.weight"), p + ".conv1.1"), 0)
        return self._conv(x + self._fourier_unit(x, p + ".fu"), p + ".conv2.weight")

    def _ffc(
        self,
        xl: mx.array,
        xg: mx.array | None,
        p: str,
        global_in: float,
        global_out: float,
        stride: int,
    ) -> tuple[mx.array | None, mx.array | None]:
        out_l: mx.array | None = None
        out_g: mx.array | None = None
        xlp = _reflect_pad(xl, 1)
        if global_out != 1:
            out_l = self._conv(xlp, p + ".ffc.convl2l.weight", stride)
            if global_in > 0 and xg is not None:
                out_l = out_l + self._conv(
                    _reflect_pad(xg, 1), p + ".ffc.convg2l.weight", stride
                )
        if global_out != 0:
            out_g = self._conv(xlp, p + ".ffc.convl2g.weight", stride)
            if global_in > 0 and xg is not None:
                out_g = out_g + self._spectral(xg, p + ".ffc.convg2g")
        rl = mx.maximum(self._bn(out_l, p + ".bn_l"), 0) if out_l is not None else None
        rg = mx.maximum(self._bn(out_g, p + ".bn_g"), 0) if out_g is not None else None
        return rl, rg

    def _conv_transpose(self, x: mx.array, p: str) -> mx.array:
        y = mx.conv_transpose2d(
            x, self._w[p + ".weight"], stride=2, padding=1, output_padding=1
        )
        return y + self._w[p + ".bias"]

    def __call__(
        self, x: mx.array, on_stage: Callable[[mx.array], None] | None = None
    ) -> mx.array:
        def stage(v: mx.array) -> None:
            if on_stage is not None:
                on_stage(v)

        w = self._w
        x = self._conv(_reflect_pad(x, 3), "model.1.ffc.convl2l.weight")
        x = mx.maximum(self._bn(x, "model.1.bn_l"), 0)
        stage(x)
        xl, _ = self._ffc(x, None, "model.2", 0, 0, 2)
        assert xl is not None
        stage(xl)
        xl, _ = self._ffc(xl, None, "model.3", 0, 0, 2)
        assert xl is not None
        stage(xl)
        xl, xg = self._ffc(xl, None, "model.4", 0, _GLOBAL_RATIO, 2)
        assert xl is not None and xg is not None
        stage(xl)
        stage(xg)
        for i in range(_FIRST_BLOCK, _END_BLOCK):
            il, ig = xl, xg
            yl, yg = self._ffc(xl, xg, f"model.{i}.conv1", _GLOBAL_RATIO, _GLOBAL_RATIO, 1)
            assert yl is not None and yg is not None
            yl, yg = self._ffc(yl, yg, f"model.{i}.conv2", _GLOBAL_RATIO, _GLOBAL_RATIO, 1)
            assert yl is not None and yg is not None
            xl, xg = il + yl, ig + yg
            stage(xl)
            stage(xg)
        x = mx.concatenate([xl, xg], -1)
        for convt, bn in (("model.24", "model.25"), ("model.27", "model.28"), ("model.30", "model.31")):
            x = mx.maximum(self._bn(self._conv_transpose(x, convt), bn), 0)
            stage(x)
        x = mx.conv2d(_reflect_pad(x, 3), w["model.34.weight"]) + w["model.34.bias"]
        return mx.sigmoid(x)
