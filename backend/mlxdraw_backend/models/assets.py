"""Support-asset resolution: DMD2 LoRA, TAESD decoder, CLIP tokenizers, VLM,
ASR, SAM 2.1 cut-out checkpoint, soft-matte model, MoGe-3 geometry model,
LaMa object-removal model, NSFW detector, union ControlNet.

Every non-checkpoint asset the backend needs resolves automatically through
the HF cache (@doc docs/backend/model-management.md) — no user choice,
sha-pinned.
Downloads go
through `hf_hub_download`; pins are verified by hashing the
resolved file after download/cache-hit resolution, so a corrupted or
substituted file can never load silently.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path

from huggingface_hub import hf_hub_download, try_to_load_from_cache
from huggingface_hub.utils import tqdm

DMD2_LORA = (
    "tianweiy/DMD2",
    "dmd2_sdxl_4step_lora_fp16.safetensors",
    "b3d9173815a4b595991c3a7a0e0e63ad821080f314a0b2a3cc31ecd7fcf2cbb8",
)
TAESD_DECODER = (
    "madebyollin/taesdxl",
    "taesdxl_decoder.safetensors",
    "f6013131e7eb412ef20113f1acc2ea7d3e47e53196ca0530fa65d9b61d814b61",
)
# Tokenizer files the in-flight loader needs (not carried inside single-file
# checkpoints). Plain text/json files: no LFS pin, verified by successful
# parse at tokenizer build time.
CLIP_L_TOKENIZER = ("openai/clip-vit-large-patch14", ("vocab.json", "merges.txt"))
CLIP_BIG_TOKENIZER = (
    "laion/CLIP-ViT-bigG-14-laion2B-39B-b160k",
    ("vocab.json", "merges.txt"),
)
# VLM: revision-pinned Qwen3.5-2B 4-bit whole-snapshot (weights, tokenizer,
# chat template and processor configs in one repo).
VLM_REPO = "mlx-community/Qwen3.5-2B-4bit"
VLM_REVISION = "674aaa7240b91e8012fcad5d791b7dfe5ba90207"
# Files that must all be present before the snapshot counts as cached. The
# weights are listed because the small files arrive first in a download.
VLM_FILES = (
    "config.json",
    "tokenizer_config.json",
    "preprocessor_config.json",
    "model.safetensors",
)
# ASR: revision-pinned Qwen3-ASR 0.6B 8-bit whole-snapshot (single-file model).
ASR_REPO = "mlx-community/Qwen3-ASR-0.6B-8bit"
ASR_REVISION = "89e96d92ba34aca20b3e29fb10cc284097d1219f"
ASR_FILES = VLM_FILES
# Cut-out segmentation: MLX-native SAM 2.1 small checkpoint (single converted
# safetensors, LFS sha-pinned; runtime library `mlx-sam` resolves nothing on
# its own, the checkpoint comes through this same pinned path).
SAM_REPO = "avbiswas/sam2.1-hiera-small-mlx"
SAM_FILENAME = "model.safetensors"
SAM_SHA256 = "433341d81d6f0d27a6115574c7596a412c651f48ab6923ef1a845e098cd3f348"
# Soft matte: ViTMatte-S (Hugging Face `hustvl`), single safetensors,
# LFS sha-pinned.
MATTING_REPO = "hustvl/vitmatte-small-composition-1k"
MATTING_FILENAME = "model.safetensors"
MATTING_SHA256 = "bda9289db1bb6762d978b42d1c62ae3f34daf7497171a347a1d09657efd788cb"
# Geometry: MoGe-3 ViT-G, fp32 MLX conversion (a single weights file, LFS
# sha-pinned, next to small config files that carry no pin).
GEOMETRY_REPO = "mlx-community/moge-3-vitg-mlx-fp32"
GEOMETRY_FILENAME = "model.safetensors"
GEOMETRY_SHA256 = "91d3a142dd78437acec9fb386f1bb61e214e389b9bba02dd4cf6160117e200e5"
GEOMETRY_SIDECARS = ("config.json", "preprocessor_config.json")
# Object removal: Big-LaMa, fp32 MLX conversion (single safetensors, already
# in MLX layout, LFS sha-pinned; revision 92a388ff at pinning time).
LAMA_REPO = "mlx-community/LaMa-fp32"
LAMA_FILENAME = "model.safetensors"
LAMA_SHA256 = "166187544dc18cce9743ca258e70bd3cf5fd49c5b344cccac67d5505cc6dac91"
# Replace: xinsir union ControlNet ProMax for SDXL (single safetensors, LFS
# sha-pinned); its repaint slot draws a masked area anew.
CONTROLNET_UNION = (
    "xinsir/controlnet-union-sdxl-1.0",
    "diffusion_pytorch_model_promax.safetensors",
    "9fae2e50cb431bfcbe05822b59ec2228df545ef27f711dea8949e9f4ed9f7cdc",
)


# SFW screening: Marqo NSFW detector (ViT-tiny, Apache-2.0), single safetensors,
# LFS sha-pinned.
NSFW_DETECTOR_REPO = "Marqo/nsfw-image-detection-384"
NSFW_DETECTOR_FILENAME = "model.safetensors"
NSFW_DETECTOR_SHA256 = "6bf2e0f64a1d20169736c2836e3a787b12379fdc08ba87f7d94a7a3d58eeefce"


class AssetError(RuntimeError):
    """A support asset is missing or fails its pin verification."""


def sha256_file(path: Path, block: int = 1 << 20) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(block):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass(frozen=True)
class AssetSpec:
    repo_id: str
    filename: str
    sha256: str | None = None  # LFS pin; None = no content pin


DMD2_LORA_SPEC = AssetSpec(*DMD2_LORA)
TAESD_DECODER_SPEC = AssetSpec(*TAESD_DECODER)
SAM_SPEC = AssetSpec(SAM_REPO, SAM_FILENAME, SAM_SHA256)
MATTING_SPEC = AssetSpec(MATTING_REPO, MATTING_FILENAME, MATTING_SHA256)
GEOMETRY_SPEC = AssetSpec(GEOMETRY_REPO, GEOMETRY_FILENAME, GEOMETRY_SHA256)
LAMA_SPEC = AssetSpec(LAMA_REPO, LAMA_FILENAME, LAMA_SHA256)
CONTROLNET_SPEC = AssetSpec(*CONTROLNET_UNION)
NSFW_DETECTOR_SPEC = AssetSpec(
    NSFW_DETECTOR_REPO, NSFW_DETECTOR_FILENAME, NSFW_DETECTOR_SHA256
)


def cached_snapshot_path(
    repo_id: str, filename: str, revision: str | None = None
) -> Path | None:
    """Existing cache entry for a repo file, or None (offline-safe).

    `try_to_load_from_cache` returns a str path, the `_CACHED_NO_EXIST`
    sentinel, or None; only a real path counts.
    """
    hit = try_to_load_from_cache(repo_id, filename, revision=revision)
    return Path(hit) if isinstance(hit, (str, Path)) else None


# Files whose pin already verified, keyed by what identifies their bytes in
# the cache. Status polling would otherwise re-hash multi-gigabyte weights.
_VERIFIED: set[tuple[str, int, int, str]] = set()


def _verified(path: Path, sha256: str) -> bool:
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns, sha256)
    if key in _VERIFIED:
        return True
    if sha256_file(path) != sha256:
        return False
    _VERIFIED.add(key)
    return True


def resolve_local(spec: AssetSpec) -> Path | None:
    """Existing cache entry for the asset, verified, or None (offline-safe)."""
    hit = cached_snapshot_path(spec.repo_id, spec.filename)
    if hit is not None and (spec.sha256 is None or _verified(hit, spec.sha256)):
        return hit
    return None


def snapshot_cached(repo_id: str, revision: str, files: tuple[str, ...]) -> bool:
    """Whether every listed file of a pinned snapshot is in the cache."""
    return all(
        cached_snapshot_path(repo_id, name, revision) is not None for name in files
    )


def vlm_cached() -> bool:
    return snapshot_cached(VLM_REPO, VLM_REVISION, VLM_FILES)


def asr_cached() -> bool:
    return snapshot_cached(ASR_REPO, ASR_REVISION, ASR_FILES)


def ensure_geometry_files(
    allow_network: bool = True, tqdm_class: type[tqdm] | None = None
) -> Path:
    """The MoGe-3 snapshot directory: pinned weights plus its config files."""
    weights = ensure_asset(GEOMETRY_SPEC, allow_network, tqdm_class)
    for name in GEOMETRY_SIDECARS:
        ensure_asset(AssetSpec(GEOMETRY_REPO, name), allow_network)
    return weights.parent


def ensure_asset(
    spec: AssetSpec,
    allow_network: bool = True,
    tqdm_class: type[tqdm] | None = None,
) -> Path:
    """Resolve the asset path, downloading once; verify the sha pin.

    `tqdm_class` receives the download's byte progress."""
    local = resolve_local(spec)
    if local is not None:
        return local
    if not allow_network:
        raise AssetError(
            f"asset not cached and offline: {spec.repo_id}/{spec.filename}"
        )
    path = Path(
        hf_hub_download(
            repo_id=spec.repo_id, filename=spec.filename, tqdm_class=tqdm_class
        )
    )
    if spec.sha256 is not None and sha256_file(path) != spec.sha256:
        os.remove(path)
        raise AssetError(
            f"asset sha256 mismatch for {spec.repo_id}/{spec.filename} "
            f"(expected {spec.sha256}); file removed"
        )
    return path


def ensure_tokenizer_files(allow_network: bool = True) -> tuple[Path, Path, Path, Path]:
    """vocab+merges for CLIP-L and CLIP-bigG (in-flight loader input)."""
    paths: list[Path] = []
    for repo, (vocab_file, merges_file) in (CLIP_L_TOKENIZER, CLIP_BIG_TOKENIZER):
        for filename in (vocab_file, merges_file):
            paths.append(ensure_asset(AssetSpec(repo, filename), allow_network))
    return (paths[0], paths[1], paths[2], paths[3])


SUPPORT_ASSET_KEYS = (
    "dmd2_lora",
    "taesd_decoder",
    "nsfw_detector",
    "clip_tokenizers",
    "vlm",
    "asr",
    "segmentation",
    "matting",
    "geometry",
    "lama",
    "controlnet",
)


def support_asset_presence() -> dict[str, bool]:
    """Offline presence check for every support asset (GET /models status).

    VLM and ASR presence means the pinned revision's weights, config and
    tokenizer/preprocessor files.
    """
    return {
        "dmd2_lora": resolve_local(DMD2_LORA_SPEC) is not None,
        "taesd_decoder": resolve_local(TAESD_DECODER_SPEC) is not None,
        "nsfw_detector": resolve_local(NSFW_DETECTOR_SPEC) is not None,
        "segmentation": resolve_local(SAM_SPEC) is not None,
        "matting": resolve_local(MATTING_SPEC) is not None,
        "geometry": resolve_local(GEOMETRY_SPEC) is not None
        and all(
            cached_snapshot_path(GEOMETRY_REPO, name) is not None
            for name in GEOMETRY_SIDECARS
        ),
        "lama": resolve_local(LAMA_SPEC) is not None,
        "controlnet": resolve_local(CONTROLNET_SPEC) is not None,
        "vlm": vlm_cached(),
        "asr": asr_cached(),
        "clip_tokenizers": all(
            cached_snapshot_path(repo, filename) is not None
            for repo, files in (CLIP_L_TOKENIZER, CLIP_BIG_TOKENIZER)
            for filename in files
        ),
    }


def support_asset_sizes() -> dict[str, int | None]:
    """Cached size per support asset, or None when not fully present.

    Single-file assets stat the resolved file; the VLM and ASR sum their
    pinned snapshot trees. All
    offline-safe (never downloads).
    """
    sizes: dict[str, int | None] = {}

    for key, spec in (
        ("dmd2_lora", DMD2_LORA_SPEC),
        ("taesd_decoder", TAESD_DECODER_SPEC),
        ("nsfw_detector", NSFW_DETECTOR_SPEC),
        ("segmentation", SAM_SPEC),
        ("matting", MATTING_SPEC),
        ("geometry", GEOMETRY_SPEC),
        ("lama", LAMA_SPEC),
        ("controlnet", CONTROLNET_SPEC),
    ):
        path = resolve_local(spec)
        sizes[key] = path.stat().st_size if path is not None else None

    tokenizer_files = [
        cached_snapshot_path(repo, filename)
        for repo, files in (CLIP_L_TOKENIZER, CLIP_BIG_TOKENIZER)
        for filename in files
    ]
    if all(p is not None for p in tokenizer_files):
        sizes["clip_tokenizers"] = sum(
            p.stat().st_size for p in tokenizer_files if p is not None
        )
    else:
        sizes["clip_tokenizers"] = None

    vlm_config = cached_snapshot_path(VLM_REPO, "config.json", VLM_REVISION)
    if vlm_config is None:
        sizes["vlm"] = None
    else:
        sizes["vlm"] = sum(
            p.stat().st_size for p in vlm_config.parent.rglob("*") if p.is_file()
        )

    asr_config = cached_snapshot_path(ASR_REPO, "config.json", ASR_REVISION)
    if asr_config is None:
        sizes["asr"] = None
    else:
        sizes["asr"] = sum(
            p.stat().st_size for p in asr_config.parent.rglob("*") if p.is_file()
        )

    return sizes
