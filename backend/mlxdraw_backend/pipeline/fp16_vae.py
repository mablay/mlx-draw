"""Runtime speed variant: fp16 VAE (measured -41% decode).

The autoencoder is the pipeline's fp32 component; casting it to fp16 in
memory keeps the converted dir untouched. The pristine fp32 parameter tree is
returned alongside so a decode-check fidelity gate can restore the exact
on-disk fp32 weights later (a fp16->fp32 re-cast would NOT restore them — the
fp16 cast is lossy). `autoencoder.encode` is wrapped so encode input follows
the weight dtype (decode already gets fp16 latents; encode sees fp32 pixels,
which would otherwise promote every kernel back to fp32 — measured 0.77 s vs
0.49 s encode before this was caught).

Fidelity: decode-only check on identical latents through the pristine fp32
VAE and the fp16 VAE — max|diff| 2.50e-02, PSNR 64.9 dB, 0.000% of pixels
> 0.05. Render diff vs the fp32 baseline: PSNR 58+ dB.

Decode-phase budget only: the Metal memory/cache limits are applied at the
top of `decode_checked` and cleared at render entry (`apply_sampling_budget`)
— never as a side effect of the setup encodes, where they throttle the
following sampling loop (pipeline.metal_budget).
"""

from __future__ import annotations

import time
from typing import Any, cast

import mlx.core as mx
import numpy as np
from mlx.utils import tree_flatten, tree_map

from .metal_budget import apply_decode_budget


def cast_vae_fp16(bundle) -> dict:
    """Cast the bundle's autoencoder to fp16 in place; keep pristine fp32 refs.

    Returns timing info; the fp32 parameter tree is stored on
    `bundle.vae_fp32_params` for the fidelity gate / restoration.
    """
    t0 = time.time()
    fp32_params = bundle.autoencoder.parameters()
    flat = [
        p
        for _, p in cast(list[tuple[str, Any]], tree_flatten(fp32_params))
    ]
    assert all(p.dtype == flat[0].dtype for p in flat), "VAE dtype is not uniform"

    orig_encode = bundle.autoencoder.encode
    bundle.vae_fp32_params = fp32_params
    bundle.autoencoder.update(tree_map(lambda p: p.astype(mx.float16), fp32_params))
    mx.eval(bundle.autoencoder.parameters())
    # Weight dtype AFTER the cast (captured pre-cast it would be fp32 and the
    # wrapper would promote every encode kernel back to fp32).
    ae_dtype = cast(
        list[tuple[str, Any]], tree_flatten(bundle.autoencoder.parameters())
    )[0][1].dtype

    def encode(x, _orig=orig_encode, _dtype=ae_dtype):
        return _orig(x.astype(_dtype))

    bundle.autoencoder.encode = encode
    return {"cast_seconds": time.time() - t0, "vae_dtype": str(ae_dtype)}


def decode_checked(bundle, latent: mx.array) -> mx.array:
    """fp16 decode with an fp32 fallback for overflow-prone VAEs.

    The stock SDXL-base-1.0 VAE overflows fp16 in the decoder (NaN output —
    the reason diffusers' `force_upcast: true` exists; the fp16-safe 0.9 VAE
    is what most fine-tunes bake in). Such VAEs are upcast to fp32, mirroring
    diffusers: decode fp16 first (the fast path), and on non-finite output
    restore the pristine fp32 weights, decode again, and leave the VAE fp32
    for the bundle's lifetime.
    """
    apply_decode_budget()
    image = mx.clip(
        bundle.autoencoder.decode(latent.astype(mx.float16)) / 2 + 0.5, 0, 1
    )
    mx.eval(image)
    fp32_params = getattr(bundle, "vae_fp32_params", None)
    if bool(mx.isfinite(image).all()) or fp32_params is None:
        return image

    bundle.autoencoder.update(fp32_params)
    mx.eval(bundle.autoencoder.parameters())
    image = mx.clip(
        bundle.autoencoder.decode(latent.astype(mx.float16)) / 2 + 0.5, 0, 1
    )
    mx.eval(image)
    bundle.vae_fp16_ok = False
    return image


def encode_checked(bundle, pixels01: np.ndarray) -> mx.array:
    """fp16 encode with an fp32 fallback — the encode-side mirror of
    :func:`decode_checked`.

    The stock SDXL-base-1.0 VAE also overflows fp16 on encode (NaN latent:
    the posterior mean blows up mid-encoder), which poisoned every masked
    render running on such a checkpoint. Encode fp16 first (the fast path),
    and on non-finite output restore the pristine fp32 weights, encode
    again, and leave the VAE fp32 for the bundle's lifetime. pixels01:
    (H, W, 3) float [0, 1] — the [-1, 1] VAE rescale happens here. The
    decode budget is deliberately NOT applied here: encode is setup work
    that precedes the sampling loop, and the decode limits would throttle
    it (pipeline.metal_budget).
    """
    t = mx.array(pixels01[None] * 2.0 - 1.0)
    mean = _encode_mean(bundle.autoencoder.encode(t))
    mx.eval(mean)
    fp32_params = getattr(bundle, "vae_fp32_params", None)
    if bool(mx.isfinite(mean).all()) or fp32_params is None:
        return mean.astype(mx.float32)

    bundle.autoencoder.update(fp32_params)
    mx.eval(bundle.autoencoder.parameters())
    mean = _encode_mean(bundle.autoencoder.encode(t))
    mx.eval(mean)
    bundle.vae_fp16_ok = False
    return mean.astype(mx.float32)


def _encode_mean(result: Any) -> mx.array:
    """The vendored `autoencoder.encode` returns a (mean, logvar) tuple; the
    fp16 runtime wrapper passes it through unchanged."""
    return result[0] if isinstance(result, tuple) else result
