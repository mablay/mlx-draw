"""PNG/pixels and color-domain conversions ([0, 1] vs [-1, 1] guard).

Domain rules (each one bit a real bug before being pinned here):

- Every PNG and pixel buffer in/out of the app is [0, 1] float.
- The VAE expects [-1, 1] on encode; feeding [0, 1] produced a
  white-halo/washed-out fill bug. `pixels01_to_vae` does the rescale.
- The vendored MLX `autoencoder.decode` returns [0, 1] already (it applies
  x/2 + 0.5 internally) — decode output must NOT be remapped a second time;
  the saver double-remap halved contrast (blacks pinned at 0.498).
"""

from __future__ import annotations

import io

import mlx.core as mx
import numpy as np
from PIL import Image


def png_to_pixels01(png: bytes) -> np.ndarray:
    """PNG bytes -> (H, W, 3) float32 pixels in [0, 1] (LoadImage convention)."""
    img = Image.open(io.BytesIO(png)).convert("RGB")
    return np.asarray(img, dtype=np.float32) / 255.0


def png_dims(png: bytes) -> tuple[int, int]:
    """(width, height) from the PNG header only (no full decode)."""
    with Image.open(io.BytesIO(png)) as img:
        return img.width, img.height


def png_to_mask01(png: bytes) -> np.ndarray:
    """Mask PNG bytes -> (H, W) float32 in [0, 1], 1 = repaint.

    Alpha-bearing PNGs read their alpha channel as the mask (the app's
    sprite alpha masks); anything else reads luminance — any mask PNG is
    accepted.
    """
    img = Image.open(io.BytesIO(png))
    if img.mode in ("RGBA", "LA") or (
        img.mode == "P" and "transparency" in img.info
    ):
        img = img.convert("RGBA")
        return np.asarray(img.getchannel("A"), dtype=np.float32) / 255.0
    return np.asarray(img.convert("L"), dtype=np.float32) / 255.0


def mask01_to_png(mask01: np.ndarray) -> bytes:
    """(H, W) [0, 1] float mask -> single-channel grayscale PNG (255 = full)."""
    arr = (np.clip(np.asarray(mask01, dtype=np.float32), 0.0, 1.0) * 255.0).astype(
        np.uint8
    )
    buf = io.BytesIO()
    Image.fromarray(arr, mode="L").save(buf, format="PNG")
    return buf.getvalue()


def pixels01_to_png(pixels01: np.ndarray | mx.array) -> bytes:
    """[0, 1] float pixels -> PNG bytes. Clips; NO second remap (B3 rule)."""
    x = mx.clip(mx.array(np.asarray(pixels01)), 0, 1) * 255.0
    arr = np.asarray(x.astype(mx.uint8))
    if arr.ndim == 4:
        arr = arr[0]
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def pixels01_to_jpeg(pixels01: np.ndarray | mx.array, quality: int = 85) -> bytes:
    """[0, 1] float pixels -> full-res JPEG bytes (WS preview frames)."""
    x = mx.clip(mx.array(np.asarray(pixels01)), 0, 1) * 255.0
    arr = np.asarray(x.astype(mx.uint8))
    if arr.ndim == 4:
        arr = arr[0]
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def pixels01_to_vae(pixels01: np.ndarray) -> mx.array:
    """[0, 1] pixels -> (1, H, W, 3) batched tensor in [-1, 1] for the VAE.

    The vendored MLX autoencoder expects the [-1, 1] range; the rescale
    (`pixels * 2 - 1`) provides it.
    """
    return mx.array(pixels01[None] * 2.0 - 1.0)
