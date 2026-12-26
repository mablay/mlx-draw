"""LoRA merge into an MLX UNet.

Merge math: delta = mat1.flatten(1) @ mat2.flatten(1) reshaped to the weight
shape, scale = strength * (alpha / rank) (alpha default 1.0), computed in
fp32, cast to the weight dtype, added to the weight. Conv LoRA up kernels are
1x1, so flatten->mm covers 4D weights too; the delta is then transposed into
MLX's (o, kh, kw, i) conv layout.

MLX<->diffusers key inversion is token-wise (to_q -> query_proj,
ff.net.0.proj -> linear1/linear2 GEGLU split, mid_block.resnets.0 ->
mid_blocks.0, downsamplers.0.conv -> downsample). The merge mutates the UNet
in place and reports matched/unmatched keys; unmatched LoRA keys raise so a
partially-consumed file can never pass silently.

Reference point for the DMD2 SDXL asset: the file patches 858 params with
alpha/rank = 0.125 and zero unmatched keys; it carries only `lora_unet_*`
keys (no `lora_te1_*`/`lora_te2_*`), so clip strength is a no-op for that
asset and text-encoder keys are reported as leftovers, never merged here.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, cast

import mlx.core as mx
from mlx import nn
from mlx.utils import tree_flatten, tree_unflatten

# MLX module-path token(s) -> diffusers module path (used inside lora keys).
_TOKEN_MAP = {
    "downsample": "downsamplers.0.conv",
    "upsample": "upsamplers.0.conv",
    "query_proj": "to_q",
    "key_proj": "to_k",
    "value_proj": "to_v",
    "out_proj": "to_out.0",
    "linear3": "ff.net.2",
    # GEGLU: diffusers ff.net.0.proj is one (2*hidden, in) weight; MLX splits
    # it into linear1 (first half) / linear2 (second half), matching how
    # mlx_vendor.model_io.map_unet_weights splits it on load.
    "linear1": "ff.net.0.proj",
    "linear2": "ff.net.0.proj",
}
_MID_MAP = {
    "0": "mid_block.resnets.0",
    "1": "mid_block.attentions.0",
    "2": "mid_block.resnets.1",
}


def _mlx_module_to_diffusers(mlx_mod: str) -> tuple[str, bool]:
    """Return (diffusers module path, is_geglu_half) for an MLX module path."""
    tokens = mlx_mod.split(".")
    out: list[str] = []
    is_geglu = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok == "mid_blocks" and i + 1 < len(tokens):
            out.append(_MID_MAP[tokens[i + 1]])
            i += 2
            continue
        if tok in _TOKEN_MAP:
            mapped = _TOKEN_MAP[tok]
            is_geglu = is_geglu or tok in ("linear1", "linear2")
            out.append(mapped)
            i += 1
            continue
        out.append(tok)
        i += 1
    return ".".join(out), is_geglu


class LoraMergeError(RuntimeError):
    """Raised when LoRA keys do not fully match the UNet parameter tree."""


# Weights merged per evaluation.
MERGE_BATCH = 32


def merge_lora_unet(unet: nn.Module, lora_file: Path, strength: float = 1.0) -> dict:
    """Merge LoRA deltas into an MLX UNet, in place.

    Returns a report dict (matched/applied/alpha stats). Raises LoraMergeError
    on unmatched lora keys.
    """
    lora = cast(dict[str, mx.array], mx.load(str(lora_file)))
    matched: set[str] = set()
    unmatched_targets: list[str] = []
    scales: set[float] = set()

    # Deltas are lazy ops over the loaded LoRA arrays; evaluating them batch
    # by batch makes the merge real before sampling and frees each batch's
    # unmerged weights, so the UNet is never held twice.
    applied = 0
    updates: dict[str, mx.array] = {}

    def flush() -> None:
        nonlocal applied
        unet.update(tree_unflatten(list(updates.items())))
        mx.eval(list(updates.values()))
        applied += len(updates)
        updates.clear()

    params = cast(list[tuple[str, Any]], tree_flatten(unet.parameters()))
    params.reverse()
    while params:
        path, w = params.pop()
        if not path.endswith(".weight"):
            continue
        mod, is_geglu = _mlx_module_to_diffusers(path[: -len(".weight")])
        base = "lora_unet_" + mod.replace(".", "_")
        dkey, ukey = base + ".lora_down.weight", base + ".lora_up.weight"
        if ukey not in lora or dkey not in lora:
            unmatched_targets.append(path)
            continue

        down = lora[dkey].astype(mx.float32)
        up = lora[ukey].astype(mx.float32)
        rank = down.shape[0]
        alpha_key = base + ".alpha"
        alpha = cast(float, lora[alpha_key].item()) if alpha_key in lora else 1.0
        matched.add(dkey)
        matched.add(ukey)
        if alpha_key in lora:
            matched.add(alpha_key)
        scales.add(alpha / rank)

        # delta = mat1.flatten(1) @ mat2.flatten(1), reshaped to weight shape.
        delta = up.reshape(up.shape[0], rank) @ down.reshape(rank, -1)

        if w.ndim == 4:
            # torch (o, i, kh, kw) -> MLX conv (o, kh, kw, i)
            o, kh, kw, i = w.shape
            delta = delta.reshape(o, i, kh, kw).transpose(0, 2, 3, 1)
        elif is_geglu:
            hidden = w.shape[0]
            delta = (
                delta[:hidden] if path.endswith("linear1.weight") else delta[hidden:]
            )
        # 2D (Linear / 1x1-conv-squeezed) needs no reshape.

        scale = strength * (alpha / rank)
        # fp32 diff, cast to weight dtype, added to the fp16 weight.
        updates[path] = w + (scale * delta).astype(w.dtype)
        del w
        if len(updates) >= MERGE_BATCH:
            flush()

    flush()
    mx.eval(unet.parameters())

    leftover = sorted(set(lora.keys()) - matched)
    report = {
        "applied_weights": applied,
        "scales_alpha_over_rank": sorted(scales),
        "unmatched_target_params": unmatched_targets,
        "unmatched_lora_keys": leftover,
    }
    if leftover:
        raise LoraMergeError(
            f"unmatched LoRA keys: {leftover[:8]}{'…' if len(leftover) > 8 else ''}"
        )
    return report
