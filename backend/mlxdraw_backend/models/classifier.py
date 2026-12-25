"""Safetensors-header classification of single-file checkpoints.

Cheap: reads only the 8-byte header length + the JSON header (no tensor
bytes touched). Used by `GET /models` (offline discovery) and by the loader
to reject non-SDXL-base checkpoints with a typed error instead of a remap
failure.
"""

from __future__ import annotations

import json
import math
import struct
from pathlib import Path
from typing import Any, Literal

Architecture = Literal["sdxl", "sdxl-refiner", "sd1.5", "unknown"]

# diffusers folder-layout UNet roots (the remapped key space)
DIFFUSERS_UNET_ROOTS = ("down_blocks.", "up_blocks.", "mid_block.")

UNET_PREFIX = "model.diffusion_model."
CLIP_L_PREFIX = "conditioner.embedders.0.transformer."
CLIP_BIG_PREFIX = "conditioner.embedders.1.model."
REFINER_BIG_PREFIX = "conditioner.embedders.0.model."


def read_safetensors_header(path: Path) -> dict[str, dict]:
    """Tensor metadata dict of a safetensors file (no `__metadata__` entry)."""
    with open(path, "rb") as f:
        header_len = struct.unpack("<Q", f.read(8))[0]
        header = json.loads(f.read(header_len))
    header.pop("__metadata__", None)
    return header


def classify_architecture(header: dict[str, dict]) -> Architecture:
    """Classify a single-file SD checkpoint by its key layout.

    - sdxl (base): dual CLIP conditioners — CLIP-L under
      `conditioner.embedders.0.transformer.*` and CLIP-bigG under
      `conditioner.embedders.1.model.*` (the layout the in-flight remap
      consumes).
    - sdxl-refiner: only the bigG conditioner, under embedders.0.
    - sd1.5: single CLIP-L conditioner, no bigG.
    - unknown: anything else (incl. non-ldm diffusers-layout files).
    """
    keys = header.keys()
    has_unet = any(k.startswith(UNET_PREFIX) for k in keys)
    has_clip_l = any(k.startswith(CLIP_L_PREFIX) for k in keys)
    has_big = any(k.startswith(CLIP_BIG_PREFIX) for k in keys)
    has_refiner_big = any(k.startswith(REFINER_BIG_PREFIX) for k in keys)

    if has_unet and has_clip_l and has_big:
        return "sdxl"
    if has_unet and has_refiner_big and not has_clip_l:
        return "sdxl-refiner"
    if has_unet and has_clip_l and not has_big:
        return "sd1.5"
    return "unknown"


def classify_diffusers_unet(header: dict[str, Any]) -> Architecture:
    """Classify a diffusers-layout UNet safetensors by its key roots.

    Folder-layout repos store the UNet already remapped; the same key-layout
    logic applies to a real component header and to a sharded index's
    `weight_map` keys.
    """
    keys = list(header)
    if not any(k.startswith(r) for k in keys for r in DIFFUSERS_UNET_ROOTS):
        return "unknown"
    return "sdxl"


def tensor_numel(
    header: dict[str, dict], prefixes: tuple[str, ...], exclude: tuple[str, ...] = ()
) -> int:
    """Total element count of header tensors under any of `prefixes`."""
    total = 0
    for key, meta in header.items():
        if any(key.startswith(p) for p in prefixes) and not any(
            key.startswith(e) for e in exclude
        ):
            total += int(math.prod(meta["shape"]))
    return total
