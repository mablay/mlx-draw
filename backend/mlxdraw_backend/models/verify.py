"""Per-candidate verification: one small ranged header GET, no weight bytes.

Verification confirms a catalog candidate's compatibility before any
download: a strict partial GET reads only the remote safetensors header
(8-byte length + JSON header, a few hundred KB) to classify the
architecture, detect embedded LoRA/embedding weights, and capture the
file's content hash (the resolve ETag — the LFS sha256) as the download
pin. A non-SDXL result refuses the entry with a typed error, so a
multi-gigabyte file is never fetched for nothing.

The ranged client refuses anything but a `206 Partial Content` and aborts
on oversized responses, so a server that ignores `Range` can never stream a
full checkpoint to the backend.
"""

from __future__ import annotations

import json
import re
import struct
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import requests  # pyright: ignore[reportMissingModuleSource] — inline types only, stubs installed

from .catalog import LAYOUT_FOLDER, CatalogEntry
from .classifier import (
    Architecture,
    classify_architecture,
    classify_diffusers_unet,
)

MAX_HEADER_BYTES = 2 * 1024 * 1024  # hard cap on any single header read
RESOLVE_URL = "https://huggingface.co/{repo}/resolve/main/{filename}"

_EMBEDDED_LORA_SUBSTRINGS = (".lora_",)
_EMBEDDED_LORA_PREFIXES = ("lora_", "lora.")
_EMBEDDING_PATTERN = re.compile(r"embedding_manager|text_embedders\.|learned_embed")

# Folder-layout component paths (diffusers layout, as the loader consumes
# them). Repos commonly carry fp16-suffixed variants alongside the fp32
# base files; the fp32 file is preferred when present, else the fp16
# variant, else the shard set.
UNET_FILE = "unet/diffusion_pytorch_model.safetensors"
UNET_INDEX_FILE = "unet/diffusion_pytorch_model.safetensors.index.json"
TEXT_ENCODER_FILE = "text_encoder/model.safetensors"
TEXT_ENCODER_2_FILE = "text_encoder_2/model.safetensors"
VAE_FILE = "vae/diffusion_pytorch_model.safetensors"
COMPONENT_STEMS = {
    "unet": "diffusion_pytorch_model",
    "text_encoder": "model",
    "text_encoder_2": "model",
    "vae": "diffusion_pytorch_model",
}


def component_variant_files(
    files: list[str] | tuple[str, ...], component: str
) -> list[str]:
    """The repo's weight files for one component: fp32 > fp16 > shards."""
    stem = COMPONENT_STEMS[component]
    plain = f"{component}/{stem}.safetensors"
    fp16 = f"{component}/{stem}.fp16.safetensors"
    if plain in files:
        return [plain]
    if fp16 in files:
        return [fp16]
    return sorted(
        f
        for f in files
        if f.startswith(f"{component}/{stem}-") and f.endswith(".safetensors")
    )


class CatalogUnreachableError(RuntimeError):
    """The Hub verification request failed or misbehaved."""


@dataclass
class HeaderResponse:
    """Bytes of one ranged response plus its final response headers."""

    content: bytes
    headers: dict[str, str]


def ranged_get(
    url: str,
    start: int,
    end: int,
    *,
    get: Callable[..., Any] = requests.get,
    timeout: float = 30.0,
) -> HeaderResponse:
    """Strict partial GET: refuses non-206 and oversized responses."""
    response = get(
        url,
        headers={"Range": f"bytes={start}-{end}"},
        timeout=timeout,
        stream=True,
        allow_redirects=True,
    )
    if response.status_code != 206:
        response.close()
        raise CatalogUnreachableError(
            f"server returned {response.status_code}, refusing non-partial GET for {url}"
        )
    expected = end - start + 1
    declared = response.headers.get("Content-Length")
    if declared is not None and int(declared) > expected + 1:
        response.close()
        raise CatalogUnreachableError(
            f"Content-Length {declared} exceeds requested range {expected} for {url}"
        )
    body = bytearray()
    try:
        for chunk in response.iter_content(64 * 1024):
            body.extend(chunk)
            if len(body) > expected:
                raise CatalogUnreachableError(
                    f"more bytes than the requested range for {url}"
                )
    finally:
        response.close()
    if len(body) < expected:
        raise CatalogUnreachableError(f"truncated ranged response for {url}")
    return HeaderResponse(bytes(body), dict(response.headers))


def plain_get(
    url: str,
    *,
    get: Callable[..., Any] = requests.get,
    timeout: float = 30.0,
) -> HeaderResponse:
    """Small plain GET (e.g. a sharded-UNet index json), capped."""
    response = get(url, timeout=timeout, stream=True, allow_redirects=True)
    if response.status_code != 200:
        response.close()
        raise CatalogUnreachableError(f"server returned {response.status_code} for {url}")
    body = bytearray()
    try:
        for chunk in response.iter_content(64 * 1024):
            body.extend(chunk)
            if len(body) > MAX_HEADER_BYTES:
                raise CatalogUnreachableError(f"response too large for {url}")
    finally:
        response.close()
    return HeaderResponse(bytes(body), dict(response.headers))


def resolve_url(repo_id: str, filename: str) -> str:
    return RESOLVE_URL.format(repo=repo_id, filename=filename)


def metadata_for(repo_id: str) -> tuple[dict[str, str], dict[str, int]]:
    """(sha256 pins per LFS file, file sizes) from the Hub file metadata.

    The resolve endpoint's ETag is a transfer hash for xet-backed files, not
    the content sha256, so pins come from the file metadata (LFS oids)
    instead — one metadata-only API call per verification.
    """
    from huggingface_hub import HfApi

    info = HfApi().model_info(repo_id, files_metadata=True, revision="main")
    pins: dict[str, str] = {}
    sizes: dict[str, int] = {}
    for sibling in info.siblings or []:
        if sibling.lfs is not None and sibling.lfs.sha256:
            pins[sibling.rfilename] = sibling.lfs.sha256
        if sibling.size:
            sizes[sibling.rfilename] = int(sibling.size)
    return pins, sizes


def fetch_remote_header(repo_id: str, filename: str) -> dict[str, dict]:
    """The remote safetensors header dict — 8 bytes + header only."""
    url = resolve_url(repo_id, filename)
    head = ranged_get(url, 0, 7)
    header_len = struct.unpack("<Q", head.content[:8])[0]
    if header_len > MAX_HEADER_BYTES:
        raise CatalogUnreachableError(f"header too large ({header_len} B) for {url}")
    rest = ranged_get(url, 8, 8 + header_len - 1)
    header = json.loads(rest.content[:header_len])
    header.pop("__metadata__", None)
    return header


def embedded_lora_keys(header: dict[str, dict]) -> int:
    """Count of LoRA tensors fused into the checkpoint."""
    return sum(
        1
        for key in header
        if any(s in key for s in _EMBEDDED_LORA_SUBSTRINGS)
        or key.startswith(_EMBEDDED_LORA_PREFIXES)
    )


def embedded_embedding_keys(header: dict[str, dict]) -> int:
    """Count of embedding-manager/text-embedder tensors fused into the file."""
    return sum(1 for key in header if _EMBEDDING_PATTERN.search(key))


@dataclass
class VerificationResult:
    """Compatibility facts captured for one catalog entry."""

    entry_id: str
    architecture: Architecture
    embedded_lora_keys: int = 0
    embedded_embedding_keys: int = 0
    content_hash: str | None = None  # sha256 download pin
    size_bytes: int | None = None
    pins: dict[str, str] = None  # type: ignore[assignment]  # folder layout: file -> sha
    files: list[str] = None  # type: ignore[assignment]  # folder layout: install list

    def __post_init__(self):
        if self.pins is None:
            self.pins = {}
        if self.files is None:
            self.files = []


def verify_entry(
    entry: CatalogEntry,
    *,
    known_architecture: Architecture | None = None,
) -> VerificationResult:
    """Verify one catalog entry against the live file(s).

    Single-file entries: one ranged header GET on the checkpoint file.
    Folder-layout entries: the UNet component's header (or a sharded index)
    plus pin capture for every weight component. Non-SDXL results raise
    `UnsupportedArchitectureError` before any download can start.
    """

    if entry.layout == LAYOUT_FOLDER:
        return _verify_folder(entry, known_architecture)
    return _verify_single_file(entry)


def _require_sdxl(entry: CatalogEntry, arch: Architecture) -> None:
    from .manager import UnsupportedArchitectureError

    if arch != "sdxl":
        raise UnsupportedArchitectureError(
            f"catalog entry {entry.id!r} is {arch}; this backend serves SDXL base checkpoints only"
        )


def _verify_single_file(entry: CatalogEntry) -> VerificationResult:
    assert entry.filename is not None
    header = fetch_remote_header(entry.repo_id, entry.filename)
    arch = classify_architecture(header)
    _require_sdxl(entry, arch)
    pins, sizes = metadata_for(entry.repo_id)
    return VerificationResult(
        entry_id=entry.id,
        architecture=arch,
        embedded_lora_keys=embedded_lora_keys(header),
        embedded_embedding_keys=embedded_embedding_keys(header),
        content_hash=pins.get(entry.filename),
        size_bytes=sizes.get(entry.filename),
    )


def _verify_folder(
    entry: CatalogEntry, known_architecture: Architecture | None
) -> VerificationResult:
    from huggingface_hub import list_repo_files

    files = list_repo_files(entry.repo_id)
    unet_files = component_variant_files(files, "unet")
    result = VerificationResult(entry_id=entry.id, architecture="sdxl")

    if not unet_files:
        raise CatalogUnreachableError(
            f"folder repo {entry.repo_id!r} carries no UNet component"
        )

    if len(unet_files) > 1:
        # sharded UNet: the index json's weight_map classifies the layout
        index = json.loads(
            plain_get(resolve_url(entry.repo_id, UNET_INDEX_FILE)).content
        )
        weight_map = index["weight_map"]
        arch = classify_diffusers_unet(dict.fromkeys(weight_map))
        _require_sdxl(entry, arch)
        result.architecture = arch
        result.embedded_lora_keys = sum(
            1 for k in weight_map if ".lora_" in k or k.startswith(("lora_", "lora."))
        )
    else:
        header = fetch_remote_header(entry.repo_id, unet_files[0])
        arch = classify_diffusers_unet(header)
        _require_sdxl(entry, arch)
        result.architecture = arch
        result.embedded_lora_keys = embedded_lora_keys(header)
        result.embedded_embedding_keys = embedded_embedding_keys(header)

    # sha256 pins for every weight component, from the file metadata; the
    # chosen component files (plus their configs) are the install list
    pins, sizes = metadata_for(entry.repo_id)
    chosen: list[str] = []
    for component in COMPONENT_STEMS:
        variant = component_variant_files(files, component)
        for path in variant:
            if path in pins:
                result.pins[path] = pins[path]
        chosen.extend(variant)
        config = f"{component}/config.json"
        if config in files:
            chosen.append(config)
    result.files = chosen
    result.size_bytes = sum(sizes.get(path, 0) for path in chosen)

    # folder base-vs-refiner discrimination: refiner repos carry only the
    # bigG conditioner (text_encoder_2), sd1.5 folders only CLIP-L
    if known_architecture is not None:
        result.architecture = known_architecture
    else:
        has_l = TEXT_ENCODER_FILE in files or "text_encoder/model.fp16.safetensors" in files
        has_big = (
            TEXT_ENCODER_2_FILE in files
            or "text_encoder_2/model.fp16.safetensors" in files
        )
        if has_l and has_big:
            result.architecture = "sdxl"
        elif has_big:
            from .manager import UnsupportedArchitectureError

            raise UnsupportedArchitectureError(
                f"catalog entry {entry.id!r} is sdxl-refiner; "
                "this backend serves SDXL base checkpoints only"
            )
        elif has_l:
            _require_sdxl(entry, "sd1.5")
        else:
            _require_sdxl(entry, "unknown")
    return result
