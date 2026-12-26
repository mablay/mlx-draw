"""SDXL bundle assembly: single-file in-flight loader + folder-layout loader.

Single-file chain (all in memory, no converted dir on disk —
@doc docs/backend/checkpoint-loading.md):

1. `mx.load` mmaps the original single-file safetensors (0.00 s for a 6.9 GB
   file; tensors materialize lazily on first eval).
2. models.inflight remaps ldm keys -> diffusers-layout sections (a faithful
   port of the diffusers 0.31.0 converter).
3. The vendored model_io mappers (diffusers -> MLX) populate
   the model modules — identical code path to the converted-dir loaders.

The SDXL architecture configs are pinned from the
config.json of a diffusers-converted SDXL Base 1.0 reference directory. A
mid-tier (sd1.5) or
refiner checkpoint is rejected upstream by the classifier with a typed
error; the loader additionally verifies tensor conservation on load.

Folder-layout repos (diffusers-style, per-component files) take the second
path (`load_sdxl_from_directory`): the components are already in the
diffusers layout, so no remap runs and the vendored mappers consume the
component tensors directly.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import mlx.core as mx
from mlx.utils import tree_unflatten

from ..pipeline.bundle import TEXT_ENCODERS_GB, UNET_GB, Part, SdxlBundle
from ..pipeline.mlx_vendor.clip import CLIPTextModel
from ..pipeline.mlx_vendor.config import (
    AutoencoderConfig,
    CLIPTextModelConfig,
    UNetConfig,
)
from ..pipeline.mlx_vendor.model_io import (
    map_clip_text_encoder_weights,
    map_unet_weights,
    map_vae_weights,
)
from ..pipeline.mlx_vendor.tokenizer import Tokenizer
from ..pipeline.mlx_vendor.unet import UNetModel
from ..pipeline.mlx_vendor.vae import Autoencoder
from . import inflight
from .assets import ensure_tokenizer_files

# --- pinned SDXL base architecture (diffusers-converted reference configs) ---


def _ints(*values: int) -> Any:
    """Multi-element tuple for the vendored config's `Tuple[int]` fields.

    The vendored annotations read as 1-tuples to pyright; the intended type
    is tuple[int, ...] (load_unet passes multi-element lists/tuples).
    """
    return cast(Any, values)


def _strs(*values: str) -> Any:
    return cast(Any, values)


UNET_CONFIG = UNetConfig(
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
    # the vendored loaders pass up_block_types reversed, as load_unet does
    up_block_types=_strs("UpBlock2D", "CrossAttnUpBlock2D", "CrossAttnUpBlock2D"),
    addition_embed_type="text_time",
    addition_time_embed_dim=256,
    projection_class_embeddings_input_dim=2816,
)

CLIP_L_CONFIG = CLIPTextModelConfig(
    num_layers=12,
    model_dims=768,
    num_heads=12,
    max_length=77,
    vocab_size=49408,
    projection_dim=None,
    hidden_act="quick_gelu",
)

CLIP_BIG_CONFIG = CLIPTextModelConfig(
    num_layers=32,
    model_dims=1280,
    num_heads=20,
    max_length=77,
    vocab_size=49408,
    projection_dim=1280,
    hidden_act="gelu",
)

VAE_CONFIG = AutoencoderConfig(
    in_channels=3,
    out_channels=3,
    latent_channels_out=8,
    latent_channels_in=4,
    block_out_channels=_ints(128, 256, 512, 512),
    layers_per_block=2,
    norm_num_groups=32,
    scaling_factor=0.13025,
)

# Tensor-numel conservation targets for SDXL Base 1.0 — the loader
# asserts these on every in-flight load, so a remap that drops or duplicates
# tensors fails loudly instead of silently producing a broken model.
EXPECTED_NUMEL = {
    "unet": 2_567_463_684,
    "clip_l": 123_060_480,
    "clip_big": 694_659_840,
    "vae": 83_653_863,
}


class ModelValidationError(RuntimeError):
    """A loaded checkpoint failed the conservation/finite checks."""


def _load_tokenizer(vocab_path: Path, merges_path: Path) -> Tokenizer:
    """Vendored CLIPTokenizer from vocab.json + merges.txt files."""
    import json

    with open(vocab_path, encoding="utf-8") as f:
        vocab = json.load(f)
    with open(merges_path, encoding="utf-8") as f:
        # same merge-line window the vendored loader uses (the 48894 CLIP merges)
        bpe_merges = f.read().strip().split("\n")[1 : 49152 - 256 - 2 + 1]
    bpe_merges = [tuple(m.split()) for m in bpe_merges]
    bpe_ranks = {merge: rank for rank, merge in enumerate(bpe_merges)}
    return Tokenizer(bpe_ranks, vocab)


def _section_numel(tensors: dict[str, mx.array]) -> int:
    return sum(int(v.size) for v in tensors.values())


def _load_into_model(model, mapper, tensors: dict[str, mx.array], dtype) -> None:
    """Vendored `_load_safetensor_weights` over an in-memory tensor dict."""
    pairs = []
    for key, value in tensors.items():
        pairs.extend(mapper(key, value.astype(dtype)))
    model.update(tree_unflatten(pairs))


def load_sdxl_from_file(
    checkpoint: Path,
    tokenizer_files: tuple[Path, Path, Path, Path] | None = None,
    dtype=mx.float16,
) -> SdxlBundle:
    """In-flight load: original single-file safetensors -> SdxlBundle.

    tokenizer_files: (clip_l_vocab, clip_l_merges, clip_big_vocab,
    clip_big_merges); defaults to the HF-cached assets. Weights stay lazy
    (mmap-backed) — first use pays the materialization, matching today's
    0.9-1.3 s init+merge cost basis.
    """
    checkpoint = Path(checkpoint)
    if not checkpoint.is_file():
        raise FileNotFoundError(checkpoint)

    def read() -> inflight.RemappedCheckpoint:
        sections = inflight.remap_checkpoint(
            cast(dict[str, mx.array], mx.load(str(checkpoint)))
        )
        _assert_numel(sections)
        return sections

    if tokenizer_files is None:
        tokenizer_files = ensure_tokenizer_files(allow_network=True)
    return _assemble_bundle(read, tokenizer_files, dtype)


# --- folder-layout (diffusers-style) source --------------------------------

UNET_COMPONENT = "unet/diffusion_pytorch_model.safetensors"
CLIP_L_COMPONENT = "text_encoder/model.safetensors"
CLIP_BIG_COMPONENT = "text_encoder_2/model.safetensors"
VAE_COMPONENT = "vae/diffusion_pytorch_model.safetensors"


def _component_files(directory: Path, component: str) -> list[Path]:
    """The component's safetensors file(s): single file or ordered shards.

    diffusers shards a state dict across files with distinct keys
    (`...-00001-of-0000N.safetensors` + an index json); loading merges the
    shards' key dicts in shard order. Repos commonly carry fp16-suffixed
    variants (`...fp16.safetensors`) alongside the fp32 base files; the
    plain file is preferred, else the fp16 variant, else the shard set.
    """
    stem = component.rsplit("/", 1)[-1].rsplit(".", 1)[0]
    plain = directory / component
    if plain.is_file():
        return [plain]
    fp16 = directory / component.rsplit("/", 1)[0] / f"{stem}.fp16.safetensors"
    if fp16.is_file():
        return [fp16]
    shards = sorted((directory / component.rsplit("/", 1)[0]).glob(f"{stem}-*.safetensors"))
    if shards:
        return shards
    raise FileNotFoundError(f"{directory}/{component}")


def _load_component(directory: Path, component: str) -> dict[str, mx.array]:
    tensors: dict[str, mx.array] = {}
    for path in _component_files(directory, component):
        tensors.update(cast(dict[str, mx.array], mx.load(str(path))))
    return tensors


def load_sdxl_from_directory(
    directory: Path,
    dtype=mx.float16,
) -> SdxlBundle:
    """Folder-layout load: per-component diffusers files -> SdxlBundle.

    Folder-layout repos (the format community mirrors publish) store the
    components already in the diffusers key layout, so no remap runs — the
    vendored mappers consume the component tensors directly, exactly as the
    converted reference directories load. UNet shard files are merged in
    shard order (distinct keys per shard).
    """
    directory = Path(directory)
    if not directory.is_dir():
        raise FileNotFoundError(directory)

    def read() -> inflight.RemappedCheckpoint:
        sections = inflight.RemappedCheckpoint(
            unet=_load_component(directory, UNET_COMPONENT),
            clip_l=_load_component(directory, CLIP_L_COMPONENT),
            clip_big=_load_component(directory, CLIP_BIG_COMPONENT),
            vae=_load_component(directory, VAE_COMPONENT),
        )
        _assert_numel(sections)
        return sections

    tokenizer_files = (
        directory / "tokenizer" / "vocab.json",
        directory / "tokenizer" / "merges.txt",
        directory / "tokenizer_2" / "vocab.json",
        directory / "tokenizer_2" / "merges.txt",
    )
    return _assemble_bundle(read, tokenizer_files, dtype)


def _vae_fp32_params(tensors: dict[str, mx.array]) -> dict[str, Any]:
    """The pristine VAE weights as the autoencoder's parameter tree."""
    autoencoder = Autoencoder(VAE_CONFIG)
    _load_into_model(autoencoder, map_vae_weights, tensors, mx.float32)
    return autoencoder.parameters()


def _assemble_bundle(
    read: Callable[[], inflight.RemappedCheckpoint],
    tokenizer_files: tuple[Path, Path, Path, Path],
    dtype,
) -> SdxlBundle:
    """The bundle over one reading of the checkpoint. `read` opens the file
    without reading weights; each part uses it to load again on its own."""
    sections = read()
    tokenizer_1 = _load_tokenizer(tokenizer_files[0], tokenizer_files[1])
    tokenizer_2 = _load_tokenizer(tokenizer_files[2], tokenizer_files[3])

    def unet(sections: inflight.RemappedCheckpoint) -> tuple[UNetModel]:
        model = UNetModel(UNET_CONFIG)
        _load_into_model(model, map_unet_weights, sections.unet, dtype)
        return (model,)

    def text_encoders(
        sections: inflight.RemappedCheckpoint,
    ) -> tuple[CLIPTextModel, CLIPTextModel]:
        clip_l, clip_big = CLIPTextModel(CLIP_L_CONFIG), CLIPTextModel(CLIP_BIG_CONFIG)
        mapper = map_clip_text_encoder_weights
        _load_into_model(clip_l, mapper, sections.clip_l, dtype)
        _load_into_model(clip_big, mapper, sections.clip_big, dtype)
        return clip_l, clip_big

    autoencoder = Autoencoder(VAE_CONFIG)
    _load_into_model(autoencoder, map_vae_weights, sections.vae, mx.float32)

    return SdxlBundle(
        unet_part=Part("the UNet", UNET_GB, unet(sections), lambda: unet(read())),
        text_part=Part(
            "the text encoders",
            TEXT_ENCODERS_GB,
            text_encoders(sections),
            lambda: text_encoders(read()),
        ),
        tokenizer_1=tokenizer_1,
        tokenizer_2=tokenizer_2,
        autoencoder=autoencoder,
        dtype=dtype,
        load_vae_fp32=lambda: _vae_fp32_params(read().vae),
    )


def _assert_numel(sections: inflight.RemappedCheckpoint) -> None:
    got = {
        "unet": _section_numel(sections.unet),
        "clip_l": _section_numel(sections.clip_l),
        "clip_big": _section_numel(sections.clip_big),
        "vae": _section_numel(sections.vae),
    }
    for name, expected in EXPECTED_NUMEL.items():
        if got[name] != expected:
            raise ModelValidationError(
                f"{name} numel conserved source->mlx failed: got {got[name]:,}, expected {expected:,}"
            )


def load_tokenizers(
    tokenizer_files: tuple[Path, Path, Path, Path] | None = None,
) -> tuple[Tokenizer, Tokenizer]:
    if tokenizer_files is None:
        tokenizer_files = ensure_tokenizer_files(allow_network=True)
    return (
        _load_tokenizer(tokenizer_files[0], tokenizer_files[1]),
        _load_tokenizer(tokenizer_files[2], tokenizer_files[3]),
    )
