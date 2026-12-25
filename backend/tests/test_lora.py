"""LoRA-merge invariant tests (CPU-only) on a small synthetic fixture.

The fixture proves the merge math itself — fp32 delta, alpha/rank scale, conv
NHWC transposition, GEGLU half split, mid-block key mapping — against
hand-computed deltas.
"""

from pathlib import Path
from typing import cast

import mlx.core as mx
import numpy as np
import pytest
from mlx import nn
from mlx.utils import tree_flatten

from mlxdraw_backend.pipeline.lora import LoraMergeError, merge_lora_unet

RANK = 2
ALPHA = 1.0  # default alpha -> alpha/rank = 0.5

# lora base key (diffusers token naming after the MLX->diffusers inversion)
# -> tensor shapes. down flattens to (rank, in*kh*kw); up is (out, rank).
LORA_SPECS = {
    "lora_unet_block_attn_to_q": {"up": (6, RANK), "down": (RANK, 8)},
    "lora_unet_block_attn_to_k": {"up": (6, RANK), "down": (RANK, 8)},
    "lora_unet_block_ff_net_0_proj": {"up": (32, RANK), "down": (RANK, 8)},
    "lora_unet_block_conv": {"up": (8, RANK), "down": (RANK, 4, 3, 3)},
    "lora_unet_mid_block_attentions_0_attn_to_q": {"up": (6, RANK), "down": (RANK, 8)},
}

# MLX module path (minus .weight) -> the lora base key it consumes.
PATH_TO_BASE = {
    "block.attn.query_proj": "lora_unet_block_attn_to_q",
    "block.attn.key_proj": "lora_unet_block_attn_to_k",
    "block.linear1": "lora_unet_block_ff_net_0_proj",
    "block.linear2": "lora_unet_block_ff_net_0_proj",
    "block.conv": "lora_unet_block_conv",
    "mid_blocks.1.attn.query_proj": "lora_unet_mid_block_attentions_0_attn_to_q",
}


class Attn(nn.Module):
    def __init__(self):
        super().__init__()
        self.query_proj = nn.Linear(8, 6)
        self.key_proj = nn.Linear(8, 6)


class Block(nn.Module):
    """Mirrors the vendored TransformerBlock param layout: FF linears are
    direct children (path ...linear1.weight), NOT nested under an `ff`
    attribute — the lora token map turns `linear1` into `ff.net.0.proj`."""

    def __init__(self):
        super().__init__()
        self.attn = Attn()
        self.linear1 = nn.Linear(8, 16)
        self.linear2 = nn.Linear(8, 16)
        self.conv = nn.Conv2d(4, 8, 3)  # weight (8, 3, 3, 4) in MLX NHWC


class Unet(nn.Module):
    def __init__(self):
        super().__init__()
        self.block = Block()
        self.mid_blocks = [Block(), Block()]


def _fixture_file(tmp_path: Path, extra_keys: dict | None = None) -> Path:
    arrays: dict[str, mx.array] = {}
    for base, spec in LORA_SPECS.items():
        seed = abs(hash(base)) % 2**32
        rng = np.random.default_rng(seed)
        arrays[f"{base}.lora_up.weight"] = mx.array(
            rng.standard_normal(spec["up"]).astype(np.float32)
        )
        arrays[f"{base}.lora_down.weight"] = mx.array(
            rng.standard_normal(spec["down"]).astype(np.float32)
        )
        arrays[f"{base}.alpha"] = mx.array(ALPHA)
    arrays.update(extra_keys or {})
    path = tmp_path / "fixture.safetensors"
    mx.save_safetensors(str(path), arrays)
    return path


def _flat_params(module: nn.Module) -> dict:
    return dict(tree_flatten(module.parameters()))


def test_merge_invariants(tmp_path):
    lora_path = _fixture_file(tmp_path)
    lora = cast(dict[str, mx.array], mx.load(str(lora_path)))
    unet = Unet()
    before = {
        k: np.asarray(v) for k, v in _flat_params(unet).items() if k.endswith(".weight")
    }

    report = merge_lora_unet(unet, lora_path, strength=1.0)

    # every covered weight updated exactly once; alpha/rank consumed
    assert report["applied_weights"] == len(PATH_TO_BASE) == 6
    assert report["scales_alpha_over_rank"] == [pytest.approx(ALPHA / RANK)]
    assert report["unmatched_lora_keys"] == []
    # params without LoRA entries are reported, never silently skipped
    assert all(p.endswith(".weight") for p in report["unmatched_target_params"])
    assert len(report["unmatched_target_params"]) > 0  # mid_blocks.0 has no LoRA

    after = {
        k: np.asarray(v) for k, v in _flat_params(unet).items() if k.endswith(".weight")
    }
    scale = ALPHA / RANK
    for path, base in PATH_TO_BASE.items():
        wpath = path + ".weight"
        up = np.asarray(lora[f"{base}.lora_up.weight"])
        down = np.asarray(lora[f"{base}.lora_down.weight"])
        delta = (up @ down.reshape(down.shape[0], -1)).astype(np.float32) * scale
        expected = before[wpath].copy()
        if path.endswith("conv"):
            o, kh, kw, i = before[wpath].shape
            expected += delta.reshape(o, i, kh, kw).transpose(0, 2, 3, 1)
        elif "linear1" in path:
            expected += delta[: expected.shape[0]]
        elif "linear2" in path:
            expected += delta[expected.shape[0] :]
        else:
            expected += delta
        np.testing.assert_allclose(after[wpath], expected, rtol=1e-4, atol=1e-5)


def test_merge_raises_on_unmatched_lora_keys(tmp_path):
    lora_path = _fixture_file(
        tmp_path, extra_keys={"lora_unet_stray_lora_down.weight": mx.zeros((RANK, 4))}
    )
    with pytest.raises(LoraMergeError):
        merge_lora_unet(Unet(), lora_path, strength=1.0)
