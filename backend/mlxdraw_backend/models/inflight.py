"""In-flight ldm single-file -> diffusers-layout checkpoint remap.

Replaces the one-time disk conversion (diffusers
`download_from_original_stable_diffusion_ckpt` + `save_pretrained`) with an
in-memory key remap over the lazily mmapped safetensors tensors, so a
checkpoint is loaded straight from the original single file with no
converted directory on disk (MLX safetensors loads are lazy mmaps; tensors
materialize on first eval).

The remap semantics are a faithful port of diffusers v0.31.0
(`src/diffusers/pipelines/stable_diffusion/convert_from_ckpt.py`, Apache-2.0;
the convert extra pins diffusers==0.31.0), so the mapping is
bitwise-comparable against the
diffusers-converted reference directories:

- UNet: `convert_ldm_unet_checkpoint` (block walk + `renew_*` renames +
  `assign_to_checkpoint` global renaming; attention q/k/v fused-proj splits
  never occur for this layout).
- VAE: `convert_ldm_vae_checkpoint` (+ `conv_attn_to_linear` 1x1-conv
  squeezing).
- CLIP-L (SDXL text encoder): `convert_ldm_clip_checkpoint` — strip
  `conditioner.embedders.0.transformer.` to HF `text_model.*` keys;
  `text_model.embeddings.position_ids` is dropped (HF registered buffer, not
  saved in the converted dirs either).
- CLIP-bigG (SDXL text_encoder_2): `convert_open_clip_checkpoint` with
  prefix `conditioner.embedders.1.model.` — the textenc conversion map +
  regex (`resblocks.` -> `text_model.encoder.layers.`, `ln_1` -> `layer_norm1`,
  `.c_fc.` -> `.fc1.`, `.c_proj.` -> `.fc2.`, `.attn` -> `.self_attn`),
  fused `attn.in_proj_weight/bias` split into q/k/v thirds, and
  `text_projection` transposed to `text_projection.weight`. logit_scale/
  logit_bias scalars are dropped (same as the converter).

Tensors stay lazy MLX arrays throughout (mmap-backed); all work is key
arithmetic + slicing, so the remap costs milliseconds. The downstream
diffusers->MLX mapping into the model modules lives in models.loader
(the vendored model_io mappers).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

import mlx.core as mx

UNET_PREFIX = "model.diffusion_model."
VAE_PREFIX = "first_stage_model."
CLIP_L_PREFIX = "conditioner.embedders.0.transformer."
CLIP_BIG_PREFIX = "conditioner.embedders.1.model."


class CheckpointFormatError(RuntimeError):
    """The checkpoint does not carry a loadable SDXL ldm layout."""


@dataclass
class RemappedCheckpoint:
    """diffusers-layout sections produced by :func:`remap_checkpoint`."""

    unet: dict[str, mx.array]
    clip_l: dict[str, mx.array]
    clip_big: dict[str, mx.array]
    vae: dict[str, mx.array]


def _extract(state: dict[str, mx.array], prefix: str, name: str) -> dict[str, mx.array]:
    out = {}
    for key, value in state.items():
        if key.startswith(prefix):
            out[key[len(prefix) :]] = value
    if not out:
        raise CheckpointFormatError(f"no {name} tensors under {prefix!r}")
    return out


# ---------------------------------------------------------------------------
# diffusers convert_ldm_unet_checkpoint port
# ---------------------------------------------------------------------------


def _shave_segments(path: str, n_shave_prefix_segments: int = 1) -> str:
    if n_shave_prefix_segments >= 0:
        return ".".join(path.split(".")[n_shave_prefix_segments:])
    return ".".join(path.split(".")[:n_shave_prefix_segments])


def _renew_resnet_paths(old_list: list[str], n_shave_prefix_segments: int = 0):
    mapping = []
    for old_item in old_list:
        new_item = old_item
        new_item = new_item.replace("in_layers.0", "norm1")
        new_item = new_item.replace("in_layers.2", "conv1")
        new_item = new_item.replace("out_layers.0", "norm2")
        new_item = new_item.replace("out_layers.3", "conv2")
        new_item = new_item.replace("emb_layers.1", "time_emb_proj")
        new_item = new_item.replace("skip_connection", "conv_shortcut")
        new_item = _shave_segments(new_item, n_shave_prefix_segments)
        mapping.append({"old": old_item, "new": new_item})
    return mapping


def _renew_attention_paths(old_list: list[str], n_shave_prefix_segments: int = 0):
    # Attention keys carry over unchanged (the transformer norm stays `norm`,
    # matching diffusers >= 0.30 Transformer2DModel and the reference dirs).
    mapping = []
    for old_item in old_list:
        mapping.append({"old": old_item, "new": old_item})
    return mapping


def _renew_vae_resnet_paths(old_list: list[str], n_shave_prefix_segments: int = 0):
    mapping = []
    for old_item in old_list:
        new_item = old_item.replace("nin_shortcut", "conv_shortcut")
        new_item = _shave_segments(new_item, n_shave_prefix_segments)
        mapping.append({"old": old_item, "new": new_item})
    return mapping


def _renew_vae_attention_paths(old_list: list[str], n_shave_prefix_segments: int = 0):
    mapping = []
    for old_item in old_list:
        new_item = old_item
        new_item = new_item.replace("norm.weight", "group_norm.weight")
        new_item = new_item.replace("norm.bias", "group_norm.bias")
        new_item = new_item.replace("q.weight", "to_q.weight")
        new_item = new_item.replace("q.bias", "to_q.bias")
        new_item = new_item.replace("k.weight", "to_k.weight")
        new_item = new_item.replace("k.bias", "to_k.bias")
        new_item = new_item.replace("v.weight", "to_v.weight")
        new_item = new_item.replace("v.bias", "to_v.bias")
        new_item = new_item.replace("proj_out.weight", "to_out.0.weight")
        new_item = new_item.replace("proj_out.bias", "to_out.0.bias")
        new_item = _shave_segments(new_item, n_shave_prefix_segments)
        mapping.append({"old": old_item, "new": new_item})
    return mapping


def _assign_to_checkpoint(
    paths: list[dict[str, str]],
    checkpoint: dict[str, mx.array],
    old_checkpoint: dict[str, mx.array],
    additional_replacements: list[dict[str, str]] | None = None,
) -> None:
    """diffusers assign_to_checkpoint, without the (SD1.x-only) fused
    attention-split branch: attention q/k/v splits never occur for ldm SDXL
    checkpoints, and `config` was only needed for that branch."""
    for path in paths:
        new_path = path["new"]

        # Global renaming happens here
        new_path = new_path.replace("middle_block.0", "mid_block.resnets.0")
        new_path = new_path.replace("middle_block.1", "mid_block.attentions.0")
        new_path = new_path.replace("middle_block.2", "mid_block.resnets.1")

        if additional_replacements is not None:
            for replacement in additional_replacements:
                new_path = new_path.replace(replacement["old"], replacement["new"])

        # proj_attn.weight has to be converted from conv 1D/2D to linear
        is_attn_weight = "proj_attn.weight" in new_path or (
            "attentions" in new_path and "to_" in new_path
        )
        shape = old_checkpoint[path["old"]].shape
        if is_attn_weight and len(shape) == 3:
            checkpoint[new_path] = old_checkpoint[path["old"]][:, :, 0]
        elif is_attn_weight and len(shape) == 4:
            checkpoint[new_path] = old_checkpoint[path["old"]][:, :, 0, 0]
        else:
            checkpoint[new_path] = old_checkpoint[path["old"]]


def remap_ldm_unet(
    unet_state: dict[str, mx.array], layers_per_block: int = 2
) -> dict[str, mx.array]:
    """Port of convert_ldm_unet_checkpoint for the SDXL base layout."""
    new_checkpoint: dict[str, mx.array] = {}

    new_checkpoint["time_embedding.linear_1.weight"] = unet_state["time_embed.0.weight"]
    new_checkpoint["time_embedding.linear_1.bias"] = unet_state["time_embed.0.bias"]
    new_checkpoint["time_embedding.linear_2.weight"] = unet_state["time_embed.2.weight"]
    new_checkpoint["time_embedding.linear_2.bias"] = unet_state["time_embed.2.bias"]

    # SDXL base: addition_embed_type == "text_time" (class_embed_type None).
    new_checkpoint["add_embedding.linear_1.weight"] = unet_state["label_emb.0.0.weight"]
    new_checkpoint["add_embedding.linear_1.bias"] = unet_state["label_emb.0.0.bias"]
    new_checkpoint["add_embedding.linear_2.weight"] = unet_state["label_emb.0.2.weight"]
    new_checkpoint["add_embedding.linear_2.bias"] = unet_state["label_emb.0.2.bias"]

    new_checkpoint["conv_in.weight"] = unet_state["input_blocks.0.0.weight"]
    new_checkpoint["conv_in.bias"] = unet_state["input_blocks.0.0.bias"]

    new_checkpoint["conv_norm_out.weight"] = unet_state["out.0.weight"]
    new_checkpoint["conv_norm_out.bias"] = unet_state["out.0.bias"]
    new_checkpoint["conv_out.weight"] = unet_state["out.2.weight"]
    new_checkpoint["conv_out.bias"] = unet_state["out.2.bias"]

    # Retrieves the keys for the input blocks only
    num_input_blocks = len(
        {
            ".".join(layer.split(".")[:2])
            for layer in unet_state
            if "input_blocks" in layer
        }
    )
    input_blocks = {
        layer_id: [key for key in unet_state if f"input_blocks.{layer_id}" in key]
        for layer_id in range(num_input_blocks)
    }

    # Retrieves the keys for the middle blocks only
    num_middle_blocks = len(
        {
            ".".join(layer.split(".")[:2])
            for layer in unet_state
            if "middle_block" in layer
        }
    )
    middle_blocks = {
        layer_id: [key for key in unet_state if f"middle_block.{layer_id}" in key]
        for layer_id in range(num_middle_blocks)
    }

    # Retrieves the keys for the output blocks only
    num_output_blocks = len(
        {
            ".".join(layer.split(".")[:2])
            for layer in unet_state
            if "output_blocks" in layer
        }
    )
    output_blocks = {
        layer_id: [key for key in unet_state if f"output_blocks.{layer_id}" in key]
        for layer_id in range(num_output_blocks)
    }

    for i in range(1, num_input_blocks):
        block_id = (i - 1) // (layers_per_block + 1)
        layer_in_block_id = (i - 1) % (layers_per_block + 1)

        resnets = [
            key
            for key in input_blocks[i]
            if f"input_blocks.{i}.0" in key and f"input_blocks.{i}.0.op" not in key
        ]
        attentions = [key for key in input_blocks[i] if f"input_blocks.{i}.1" in key]

        if f"input_blocks.{i}.0.op.weight" in unet_state:
            new_checkpoint[f"down_blocks.{block_id}.downsamplers.0.conv.weight"] = (
                unet_state.pop(f"input_blocks.{i}.0.op.weight")
            )
            new_checkpoint[f"down_blocks.{block_id}.downsamplers.0.conv.bias"] = (
                unet_state.pop(f"input_blocks.{i}.0.op.bias")
            )

        paths = _renew_resnet_paths(resnets)
        meta_path = {
            "old": f"input_blocks.{i}.0",
            "new": f"down_blocks.{block_id}.resnets.{layer_in_block_id}",
        }
        _assign_to_checkpoint(
            paths, new_checkpoint, unet_state, additional_replacements=[meta_path]
        )

        if len(attentions):
            paths = _renew_attention_paths(attentions)
            meta_path = {
                "old": f"input_blocks.{i}.1",
                "new": f"down_blocks.{block_id}.attentions.{layer_in_block_id}",
            }
            _assign_to_checkpoint(
                paths, new_checkpoint, unet_state, additional_replacements=[meta_path]
            )

    resnet_0 = middle_blocks[0]
    attentions = middle_blocks[1]
    resnet_1 = middle_blocks[2]

    resnet_0_paths = _renew_resnet_paths(resnet_0)
    _assign_to_checkpoint(resnet_0_paths, new_checkpoint, unet_state)

    resnet_1_paths = _renew_resnet_paths(resnet_1)
    _assign_to_checkpoint(resnet_1_paths, new_checkpoint, unet_state)

    attentions_paths = _renew_attention_paths(attentions)
    meta_path = {"old": "middle_block.1", "new": "mid_block.attentions.0"}
    _assign_to_checkpoint(
        attentions_paths,
        new_checkpoint,
        unet_state,
        additional_replacements=[meta_path],
    )

    for i in range(num_output_blocks):
        block_id = i // (layers_per_block + 1)
        layer_in_block_id = i % (layers_per_block + 1)
        output_block_layers = [_shave_segments(name, 2) for name in output_blocks[i]]
        output_block_list: dict[str, list[str]] = {}

        for layer in output_block_layers:
            layer_id, layer_name = layer.split(".")[0], _shave_segments(layer, 1)
            if layer_id in output_block_list:
                output_block_list[layer_id].append(layer_name)
            else:
                output_block_list[layer_id] = [layer_name]

        if len(output_block_list) > 1:
            resnets = [key for key in output_blocks[i] if f"output_blocks.{i}.0" in key]
            attentions = [
                key for key in output_blocks[i] if f"output_blocks.{i}.1" in key
            ]

            paths = _renew_resnet_paths(resnets)
            meta_path = {
                "old": f"output_blocks.{i}.0",
                "new": f"up_blocks.{block_id}.resnets.{layer_in_block_id}",
            }
            _assign_to_checkpoint(
                paths, new_checkpoint, unet_state, additional_replacements=[meta_path]
            )

            output_block_list = {
                k: sorted(v) for k, v in sorted(output_block_list.items())
            }
            if ["conv.bias", "conv.weight"] in output_block_list.values():
                index = list(output_block_list.values()).index(
                    ["conv.bias", "conv.weight"]
                )
                new_checkpoint[f"up_blocks.{block_id}.upsamplers.0.conv.weight"] = (
                    unet_state[f"output_blocks.{i}.{index}.conv.weight"]
                )
                new_checkpoint[f"up_blocks.{block_id}.upsamplers.0.conv.bias"] = (
                    unet_state[f"output_blocks.{i}.{index}.conv.bias"]
                )

                # Clear attentions as they have been attributed above.
                if len(attentions) == 2:
                    attentions = []

            if len(attentions):
                paths = _renew_attention_paths(attentions)
                meta_path = {
                    "old": f"output_blocks.{i}.1",
                    "new": f"up_blocks.{block_id}.attentions.{layer_in_block_id}",
                }
                _assign_to_checkpoint(
                    paths,
                    new_checkpoint,
                    unet_state,
                    additional_replacements=[meta_path],
                )
        else:
            resnet_0_paths = _renew_resnet_paths(
                output_block_layers, n_shave_prefix_segments=1
            )
            for path in resnet_0_paths:
                old_path = ".".join(["output_blocks", str(i), path["old"]])
                new_path = ".".join(
                    [
                        "up_blocks",
                        str(block_id),
                        "resnets",
                        str(layer_in_block_id),
                        path["new"],
                    ]
                )
                new_checkpoint[new_path] = unet_state[old_path]

    if any(key.startswith("model_ema") for key in unet_state):
        raise CheckpointFormatError(
            "checkpoint carries EMA weights in unexpected places"
        )
    if not new_checkpoint:
        raise CheckpointFormatError("unet remap produced no tensors")
    return new_checkpoint


# ---------------------------------------------------------------------------
# diffusers convert_ldm_vae_checkpoint port
# ---------------------------------------------------------------------------


def _conv_attn_to_linear(checkpoint: dict[str, mx.array]) -> None:
    keys = list(checkpoint.keys())
    attn_keys = ["query.weight", "key.weight", "value.weight"]
    for key in keys:
        if ".".join(key.split(".")[-2:]) in attn_keys and checkpoint[key].ndim > 2:
            checkpoint[key] = checkpoint[key][:, :, 0, 0]
        elif "proj_attn.weight" in key and checkpoint[key].ndim > 2:
            checkpoint[key] = checkpoint[key][:, :, 0]


def remap_ldm_vae(vae_state: dict[str, mx.array]) -> dict[str, mx.array]:
    """Port of convert_ldm_vae_checkpoint."""
    new_checkpoint: dict[str, mx.array] = {}

    new_checkpoint["encoder.conv_in.weight"] = vae_state["encoder.conv_in.weight"]
    new_checkpoint["encoder.conv_in.bias"] = vae_state["encoder.conv_in.bias"]
    new_checkpoint["encoder.conv_out.weight"] = vae_state["encoder.conv_out.weight"]
    new_checkpoint["encoder.conv_out.bias"] = vae_state["encoder.conv_out.bias"]
    new_checkpoint["encoder.conv_norm_out.weight"] = vae_state[
        "encoder.norm_out.weight"
    ]
    new_checkpoint["encoder.conv_norm_out.bias"] = vae_state["encoder.norm_out.bias"]

    new_checkpoint["decoder.conv_in.weight"] = vae_state["decoder.conv_in.weight"]
    new_checkpoint["decoder.conv_in.bias"] = vae_state["decoder.conv_in.bias"]
    new_checkpoint["decoder.conv_out.weight"] = vae_state["decoder.conv_out.weight"]
    new_checkpoint["decoder.conv_out.bias"] = vae_state["decoder.conv_out.bias"]
    new_checkpoint["decoder.conv_norm_out.weight"] = vae_state[
        "decoder.norm_out.weight"
    ]
    new_checkpoint["decoder.conv_norm_out.bias"] = vae_state["decoder.norm_out.bias"]

    new_checkpoint["quant_conv.weight"] = vae_state["quant_conv.weight"]
    new_checkpoint["quant_conv.bias"] = vae_state["quant_conv.bias"]
    new_checkpoint["post_quant_conv.weight"] = vae_state["post_quant_conv.weight"]
    new_checkpoint["post_quant_conv.bias"] = vae_state["post_quant_conv.bias"]

    # Retrieves the keys for the encoder down blocks only
    num_down_blocks = len(
        {
            ".".join(layer.split(".")[:3])
            for layer in vae_state
            if "encoder.down" in layer
        }
    )
    down_blocks = {
        layer_id: [key for key in vae_state if f"down.{layer_id}" in key]
        for layer_id in range(num_down_blocks)
    }

    # Retrieves the keys for the decoder up blocks only
    num_up_blocks = len(
        {".".join(layer.split(".")[:3]) for layer in vae_state if "decoder.up" in layer}
    )
    up_blocks = {
        layer_id: [key for key in vae_state if f"up.{layer_id}" in key]
        for layer_id in range(num_up_blocks)
    }

    for i in range(num_down_blocks):
        resnets = [
            key
            for key in down_blocks[i]
            if f"down.{i}" in key and f"down.{i}.downsample" not in key
        ]

        if f"encoder.down.{i}.downsample.conv.weight" in vae_state:
            new_checkpoint[f"encoder.down_blocks.{i}.downsamplers.0.conv.weight"] = (
                vae_state.pop(f"encoder.down.{i}.downsample.conv.weight")
            )
            new_checkpoint[f"encoder.down_blocks.{i}.downsamplers.0.conv.bias"] = (
                vae_state.pop(f"encoder.down.{i}.downsample.conv.bias")
            )

        paths = _renew_vae_resnet_paths(resnets)
        meta_path = {"old": f"down.{i}.block", "new": f"down_blocks.{i}.resnets"}
        _assign_to_checkpoint(
            paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
        )

    mid_resnets = [key for key in vae_state if "encoder.mid.block" in key]
    num_mid_res_blocks = 2
    for i in range(1, num_mid_res_blocks + 1):
        resnets = [key for key in mid_resnets if f"encoder.mid.block_{i}" in key]

        paths = _renew_vae_resnet_paths(resnets)
        meta_path = {"old": f"mid.block_{i}", "new": f"mid_block.resnets.{i - 1}"}
        _assign_to_checkpoint(
            paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
        )

    mid_attentions = [key for key in vae_state if "encoder.mid.attn" in key]
    paths = _renew_vae_attention_paths(mid_attentions)
    meta_path = {"old": "mid.attn_1", "new": "mid_block.attentions.0"}
    _assign_to_checkpoint(
        paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
    )
    _conv_attn_to_linear(new_checkpoint)

    for i in range(num_up_blocks):
        block_id = num_up_blocks - 1 - i
        resnets = [
            key
            for key in up_blocks[block_id]
            if f"up.{block_id}" in key and f"up.{block_id}.upsample" not in key
        ]

        if f"decoder.up.{block_id}.upsample.conv.weight" in vae_state:
            new_checkpoint[f"decoder.up_blocks.{i}.upsamplers.0.conv.weight"] = (
                vae_state[f"decoder.up.{block_id}.upsample.conv.weight"]
            )
            new_checkpoint[f"decoder.up_blocks.{i}.upsamplers.0.conv.bias"] = vae_state[
                f"decoder.up.{block_id}.upsample.conv.bias"
            ]

        paths = _renew_vae_resnet_paths(resnets)
        meta_path = {"old": f"up.{block_id}.block", "new": f"up_blocks.{i}.resnets"}
        _assign_to_checkpoint(
            paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
        )

    mid_resnets = [key for key in vae_state if "decoder.mid.block" in key]
    num_mid_res_blocks = 2
    for i in range(1, num_mid_res_blocks + 1):
        resnets = [key for key in mid_resnets if f"decoder.mid.block_{i}" in key]

        paths = _renew_vae_resnet_paths(resnets)
        meta_path = {"old": f"mid.block_{i}", "new": f"mid_block.resnets.{i - 1}"}
        _assign_to_checkpoint(
            paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
        )

    mid_attentions = [key for key in vae_state if "decoder.mid.attn" in key]
    paths = _renew_vae_attention_paths(mid_attentions)
    meta_path = {"old": "mid.attn_1", "new": "mid_block.attentions.0"}
    _assign_to_checkpoint(
        paths, new_checkpoint, vae_state, additional_replacements=[meta_path]
    )
    _conv_attn_to_linear(new_checkpoint)
    return new_checkpoint


# ---------------------------------------------------------------------------
# Text encoders
# ---------------------------------------------------------------------------

# diffusers convert_open_clip_checkpoint: stable-diffusion -> HF mapping.
_TEXTENC_CONVERSION_MAP = {
    "positional_embedding": "text_model.embeddings.position_embedding.weight",
    "token_embedding.weight": "text_model.embeddings.token_embedding.weight",
    "ln_final.weight": "text_model.final_layer_norm.weight",
    "ln_final.bias": "text_model.final_layer_norm.bias",
    "text_projection": "text_projection.weight",
}

_TEXTENC_PROTECTED = {
    re.escape(pattern): replacement
    for pattern, replacement in [
        ("resblocks.", "text_model.encoder.layers."),
        ("ln_1", "layer_norm1"),
        ("ln_2", "layer_norm2"),
        (".c_fc.", ".fc1."),
        (".c_proj.", ".fc2."),
        (".attn", ".self_attn"),
    ]
}
_TEXTENC_PATTERN = re.compile("|".join(_TEXTENC_PROTECTED.keys()))


def remap_clip_l(state: dict[str, mx.array]) -> dict[str, mx.array]:
    """Port of convert_ldm_clip_checkpoint: strip the embedder prefix.

    `text_model.embeddings.position_ids` is dropped — an HF registered
    buffer that neither the converted dirs nor the MLX model carry.
    """
    out: dict[str, mx.array] = {}
    for key, value in state.items():
        if key == "text_model.embeddings.position_ids":
            continue
        out[key] = value
    return out


def remap_clip_big(state: dict[str, mx.array]) -> dict[str, mx.array]:
    """Port of convert_open_clip_checkpoint (open_clip bigG -> HF layout).

    `position_ids`, which some merge tools write for this encoder too, is
    dropped as in `remap_clip_l`.
    """
    out: dict[str, mx.array] = {}
    # d_model for the fused in_proj splits: the projection output width
    # (1280 for SDXL bigG), matching the converter's upfront computation.
    d_model = (
        int(state["text_projection"].shape[0]) if "text_projection" in state else 1024
    )

    for key, value in state.items():
        if key == "transformer.text_model.embeddings.position_ids":
            continue

        if key in _TEXTENC_CONVERSION_MAP:
            if key.endswith("text_projection"):
                value = value.T  # contiguous handled by the eventual eval
            out[_TEXTENC_CONVERSION_MAP[key]] = value

        if key.startswith("transformer."):
            new_key = key[len("transformer.") :]
            if new_key.endswith(".in_proj_weight"):
                new_key = new_key[: -len(".in_proj_weight")]
                new_key = _TEXTENC_PATTERN.sub(
                    lambda m: _TEXTENC_PROTECTED[re.escape(m.group(0))], new_key
                )
                out[new_key + ".q_proj.weight"] = value[:d_model, :]
                out[new_key + ".k_proj.weight"] = value[d_model : d_model * 2, :]
                out[new_key + ".v_proj.weight"] = value[d_model * 2 :, :]
            elif new_key.endswith(".in_proj_bias"):
                new_key = new_key[: -len(".in_proj_bias")]
                new_key = _TEXTENC_PATTERN.sub(
                    lambda m: _TEXTENC_PROTECTED[re.escape(m.group(0))], new_key
                )
                out[new_key + ".q_proj.bias"] = value[:d_model]
                out[new_key + ".k_proj.bias"] = value[d_model : d_model * 2]
                out[new_key + ".v_proj.bias"] = value[d_model * 2 :]
            else:
                new_key = _TEXTENC_PATTERN.sub(
                    lambda m: _TEXTENC_PROTECTED[re.escape(m.group(0))], new_key
                )
                out[new_key] = value

    if "text_projection.weight" not in out:
        raise CheckpointFormatError("CLIP-bigG checkpoint carries no text_projection")
    return out


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def remap_checkpoint(
    state: dict[str, mx.array], layers_per_block: int = 2
) -> RemappedCheckpoint:
    """Remap a single-file ldm SDXL checkpoint into diffusers-layout sections.

    `state` is the full key -> lazy-tensor dict (e.g. from `mx.load`). The
    sections' keys are exactly what the diffusers-converted reference dirs
    contain,
    ready for the vendored diffusers->MLX mappers in models.loader.
    """
    unet = remap_ldm_unet(_extract(state, UNET_PREFIX, "UNet"), layers_per_block)
    vae = remap_ldm_vae(_extract(state, VAE_PREFIX, "VAE"))
    clip_l = remap_clip_l(_extract(state, CLIP_L_PREFIX, "CLIP-L text encoder"))
    clip_big = remap_clip_big(
        _extract(state, CLIP_BIG_PREFIX, "CLIP-bigG text encoder")
    )
    return RemappedCheckpoint(unet=unet, clip_l=clip_l, clip_big=clip_big, vae=vae)
