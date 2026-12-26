"""SDXL model bundle + chunked text conditioning.

The bundle is the explicit dependency-injection object every pipeline function
takes (no global state, no CLI paths). The conditioning logic mirrors the
text path in the vendored `StableDiffusion` class:

- `_chunk_tokens`: 77-token chunking — every chunk is BOS + <=75
  content tokens + EOS, padded to 77 so it fits the CLIP positional table;
  pad positions trail EOS, so the causal mask keeps them out of every content
  position's output.
- `_tokenize`: returns (rows, n_pos) — positive prompt rows followed by the
  negative prompt's rows; the shorter prompt is padded out with empty chunks
  ([BOS, EOS, pad... x75]) so pos/neg stay stackable in one encoder batch.
  CLIP-L pads with EOS, CLIP-bigG pads with 0.
- `_get_text_conditioning`: both encoders encode the full chunk batch;
  per-prompt `hidden_states[-2]` rows are concatenated along the sequence
  axis (torch.cat(..., dim=-2) semantics); pooled output comes from each
  prompt's first chunk's EOS (first_pooled = pooled[0:1]). SDXL conditioning
  is hidden_states[-2] for BOTH encoders (clip_skip -2 default).

Documented approximation: for cfg>1 with a chunked prompt, batching pos/neg
into one UNet call approximates separate per-prompt calls; the app path is
cfg 1, where the single positive pass is exact.
"""

from __future__ import annotations

import gc
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Generic, Protocol, TypeVar, cast

import mlx.core as mx
from mlx import nn

from .mlx_vendor.clip import CLIPTextModel
from .mlx_vendor.tokenizer import Tokenizer
from .mlx_vendor.unet import UNetModel
from .mlx_vendor.vae import Autoencoder

MAX_TOKENS = 77


class PromptTokenizer(Protocol):
    """Structural subset of the vendored Tokenizer the chunking uses."""

    @property
    def bos_token(self) -> int: ...

    @property
    def eos_token(self) -> int: ...

    def tokenize(self, text: str) -> list[int]: ...


# Sizes in memory (@doc docs/backend/memory.md#resident-weights).
UNET_GB = 4.78
TEXT_ENCODERS_GB = 1.52
VAE_HALF_GB = 0.16
VAE_FULL_GB = 0.31


T = TypeVar("T", bound=tuple[nn.Module, ...])


class Part(Generic[T]):
    """Modules of a checkpoint that can be dropped and read again from its
    file. Their weights are lazy until `read`."""

    def __init__(self, name: str, gb: float, modules: T, reload: Callable[[], T]):
        self.name = name
        self.gb = gb
        self._modules: T | None = modules
        self._reload = reload
        self._in_memory = False

    @property
    def modules(self) -> T:
        if self._modules is None:
            self._modules = self._reload()
        return self._modules

    @property
    def loaded(self) -> bool:
        return self._modules is not None

    @property
    def unread_gb(self) -> float:
        """What reading the weights will still take."""
        return 0.0 if self._in_memory else self.gb

    def read(self) -> None:
        mx.eval([module.parameters() for module in self.modules])
        self._in_memory = True

    def drop(self) -> bool:
        """Free the weights; whether there were any."""
        if self._modules is None:
            return False
        self._modules = None
        self._in_memory = False
        # The modules refer to each other, so only a collection frees them.
        gc.collect()
        mx.clear_cache()
        return True


@dataclass
class SdxlBundle:
    """Heap-resident SDXL model set (all weights as MLX modules).

    unet/text encoders are fp16; the autoencoder stays fp32 (the backend's
    fp16-VAE speed variant re-casts it in place — see pipeline.fp16_vae).
    """

    unet_part: Part[tuple[UNetModel]]
    text_part: Part[tuple[CLIPTextModel, CLIPTextModel]]
    tokenizer_1: Tokenizer
    tokenizer_2: Tokenizer
    autoencoder: Autoencoder
    dtype: mx.Dtype = mx.float16
    # (asset id, strength) of the LoRA merged into `unet`. Lives on the bundle
    # so it vanishes with the weights when the bundle is evicted or reloaded.
    merged_lora: tuple[str, float] | None = None
    # The VAE's precision state (pipeline.fp16_vae): whether it was cast to
    # fp16, whether fp16 works for it, the pristine fp32 weights while they
    # are kept, and how to read them from the checkpoint again.
    vae_cast: bool = False
    vae_fp16_ok: bool = True
    vae_fp32_params: dict[str, Any] | None = None
    load_vae_fp32: Callable[[], dict[str, Any]] | None = None

    def ensure_loaded(self) -> None:
        """Materialize every lazy weight (MLX "model load" cost)."""
        self.unet_part.read()
        self.text_part.read()
        mx.eval(self.autoencoder.parameters())

    @property
    def unet(self) -> UNetModel:
        return self.unet_part.modules[0]

    def drop_unet(self) -> bool:
        """Free the UNet; read again, it has no LoRA."""
        self.merged_lora = None
        return self.unet_part.drop()

    @property
    def held_gb(self) -> float:
        """What the checkpoint takes in memory at the moment."""
        parts = (self.unet_part, self.text_part)
        vae = VAE_HALF_GB if self.vae_cast and self.vae_fp16_ok else 0.0
        if not vae or self.vae_fp32_params is not None:
            vae += VAE_FULL_GB
        return vae + sum(part.gb - part.unread_gb for part in parts)


def _chunk_tokens(
    tokenizer: PromptTokenizer, text: str, pad_token: int
) -> list[list[int]]:
    """Tokenize into <=77-token chunks: every chunk is BOS + up to 75 content
    tokens + EOS, padded to 77 (chunk boundaries are word-agnostic here —
    tokens are already BPE-merged)."""
    content = tokenizer.tokenize(text)[1:-1]  # strip the raw BOS/EOS pair
    bos, eos = tokenizer.bos_token, tokenizer.eos_token
    chunks = []
    for i in range(0, len(content) or 1, 75):
        group = content[i : i + 75]
        chunk = [bos] + group + [eos]
        chunks.append(chunk + [pad_token] * (77 - len(chunk)))
    return chunks


def _tokenize(
    tokenizer: PromptTokenizer,
    text: str,
    negative_text: str | None = None,
    pad_token: int | None = None,
):
    """Rows for the positive prompt followed by the negative prompt's rows,
    plus the positive row count so callers can split the batch per prompt."""
    pad = pad_token if pad_token is not None else tokenizer.eos_token
    pos = _chunk_tokens(tokenizer, text, pad)
    n_pos = len(pos)
    if negative_text is None:
        return pos, n_pos
    neg = _chunk_tokens(tokenizer, negative_text, pad)
    empty = _chunk_tokens(tokenizer, "", pad)[0]
    if len(neg) < n_pos:
        neg += [list(empty)] * (n_pos - len(neg))
    elif len(pos) < len(neg):
        pos += [list(empty)] * (len(neg) - n_pos)
        n_pos = len(pos)
    return pos + neg, n_pos


def _merge_chunk_outputs(x: mx.array) -> mx.array:
    """Concatenate a prompt's per-chunk hidden states along the sequence axis
    (torch.cat(..., dim=-2) semantics)."""
    return mx.concatenate([x[i : i + 1] for i in range(x.shape[0])], axis=1)


def text_conditioning(
    bundle: SdxlBundle, prompt: str, negative_prompt: str = ""
) -> tuple[mx.array, mx.array]:
    """SDXL conditioning: (cross-attn conditioning (1, 77*k, 2048), pooled (1, 1280)).

    cfg>1 callers may pass a negative prompt; cfg 1 (the app's sampler) leaves
    it empty and gets pos-only conditioning (the negative pass is skipped).
    """
    # The vendored Tokenizer.tokenize returns list[list[int]] for list input;
    # for a str prompt it returns list[int] (cast narrows that documented case).
    chunks_1, n_pos = _tokenize(
        cast(PromptTokenizer, bundle.tokenizer_1), prompt, negative_prompt or None
    )
    chunks_2, _ = _tokenize(
        cast(PromptTokenizer, bundle.tokenizer_2),
        prompt,
        negative_prompt or None,
        # CLIP-bigG pads with 0, not the end token.
        pad_token=0,
    )

    text_encoder_1, text_encoder_2 = bundle.text_part.modules
    conditioning_1 = text_encoder_1(mx.array(chunks_1))
    conditioning_2 = text_encoder_2(mx.array(chunks_2))
    assert conditioning_1.hidden_states is not None
    assert conditioning_1.pooled_output is not None
    assert conditioning_2.hidden_states is not None
    assert conditioning_2.pooled_output is not None
    hidden_1 = conditioning_1.hidden_states[-2]
    hidden_2 = conditioning_2.hidden_states[-2]
    pos = mx.concatenate(
        [
            _merge_chunk_outputs(hidden_1[:n_pos]),
            _merge_chunk_outputs(hidden_2[:n_pos]),
        ],
        axis=-1,
    )
    if n_pos < len(chunks_1):
        neg = mx.concatenate(
            [
                _merge_chunk_outputs(hidden_1[n_pos:]),
                _merge_chunk_outputs(hidden_2[n_pos:]),
            ],
            axis=-1,
        )
        conditioning = mx.concatenate([pos, neg], axis=0)
    else:
        conditioning = pos
    # Pooled output comes from each prompt's first chunk's EOS.
    pooled_conditioning = conditioning_2.pooled_output[:1]
    if n_pos < len(chunks_2):
        pooled_conditioning = mx.concatenate(
            [pooled_conditioning, conditioning_2.pooled_output[n_pos : n_pos + 1]],
            axis=0,
        )
    return conditioning, pooled_conditioning


def count_prompt_tokens(bundle: SdxlBundle, prompt: str) -> tuple[int, int]:
    """CLIP-L / CLIP-bigG token counts including BOS/EOS (prompt-overflow UI).

    Both encoders are hard-wired to 77 positions
    (`position_embedding.weight[:N]` in the vendored clip.py); prompts over
    77 tokens are handled by the chunked encoding above.
    """
    t1 = len(bundle.tokenizer_1.tokenize(prompt))
    t2 = len(bundle.tokenizer_2.tokenize(prompt))
    return t1, t2
