# Checkpoint Loading

## In-memory chain

There is no converted model directory on disk. A single-file SDXL checkpoint
is turned into a heap-resident model bundle entirely in memory, in three
stages:

1. **Lazy mmap.** `mx.load` opens the original single-file safetensors and
   maps it lazily (0.00 s for a 6.9 GB file); tensors materialize on first
   eval, so first use pays the materialization cost (init + merge ≈
   0.9–1.3 s).
2. **ldm → diffusers key remap.** An in-memory remap translates the original
   ldm key layout into diffusers-layout sections, over the lazily mmapped
   tensors. All work is key arithmetic and slicing, so it costs
   milliseconds. The remap semantics are a faithful port of the diffusers
   0.31 checkpoint converter:
   - **UNet**: the converter's block walk with its resnet/attention key
     renames and global renaming (attention q/k/v fused-projection splits
     never occur for this layout).
   - **VAE**: the converter's VAE mapping plus the 1x1-conv attention
     squeezing (`conv_attn_to_linear`).
   - **CLIP-L** (text encoder 1): strip the ldm conditioner prefix down to
     HF `text_model.*` keys; the `position_ids` registered buffer is dropped.
   - **CLIP-bigG** (text encoder 2): the open-clip conversion map + regex
     (`resblocks.` → `text_model.encoder.layers.`, `ln_1` → `layer_norm1`,
     `.c_fc.` → `.fc1.`, `.c_proj.` → `.fc2.`, `.attn` → `.self_attn`), the
     fused `attn.in_proj_weight/bias` split into q/k/v thirds, and
     `text_projection` transposed to `text_projection.weight`. The
     `logit_scale`/`logit_bias` scalars are dropped, as the converter does.
3. **diffusers → MLX mapping.** The vendored `model_io` mappers populate the
   MLX modules (UNet, both CLIP text encoders, VAE) from the remapped
   sections — the same code path the converted-directory loaders use.

Tensors stay lazy MLX arrays throughout; the UNet and text encoders are
loaded as fp16, the VAE as fp32.

## Residency

- Checkpoints load **in flight** from the original safetensors on first use
  (lazy mmap; tensors materialize on first eval — init + merge lands around
  0.9–1.3 s for a 6.9 GB file) and then stay **heap-resident** in MLX
  unified memory. Two source layouts are supported: single-file ldm
  checkpoints and folder-layout (diffusers-style) repos fetched per
  component.
- Residency is capped at 2 SDXL checkpoints (configurable via
  `MLXDRAW_CHECKPOINT_LRU_CAP`); eviction drops the least-recently-used
  checkpoint. An unused checkpoint is also released under memory pressure or
  after a long idle time ([memory relief](memory-relief.md)).
- The UNet and the text encoders can be released on their own and are then
  read from the checkpoint file again, through the same chain. A UNet read
  again has no LoRA until the next job merges it.

## Architecture classification

Before any weight loads, the safetensors header's key layout classifies the
checkpoint cheaply (header bytes only, no tensor data):

- **sdxl (base)**: dual CLIP conditioners — CLIP-L under
  `conditioner.embedders.0.transformer.*` and CLIP-bigG under
  `conditioner.embedders.1.model.*`. This is the layout the remap consumes.
- **sdxl-refiner**: only the bigG conditioner, under `embedders.0`.
- **sd1.5**: a single CLIP-L conditioner, no bigG.
- **unknown**: anything else, including non-ldm (diffusers-layout) files.

The backend serves SDXL base checkpoints only; every other classification is
rejected with a typed error before loading starts, so a mid-tier or refiner
checkpoint never reaches the remap.

## Pinned architecture configs

The SDXL architecture configurations (UNet, CLIP-L, CLIP-bigG, VAE) are
pinned in the loader and mirror the `config.json` values of a
diffusers-converted SDXL Base 1.0 reference directory. Highlights:

- UNet: 4 in/out latent channels; block widths 320/640/1280; 2 layers per
  block; transformer layer counts 1/2/10; attention heads 5/10/20; cross
  attention dim 2048 everywhere; addition embed type `text_time` with a
  256-wide addition-time embedding and a 2816-wide projection input.
- CLIP-L: 12 layers, 768 dims, 12 heads, quick-GELU, max length 77, no
  projection.
- CLIP-bigG: 32 layers, 1280 dims, 20 heads, GELU, max length 77, projection
  dim 1280.
- VAE: 8 output / 4 input latent channels; block widths 128/256/512/512;
  scaling factor 0.13025.

## Verification on every load

Two guards make a broken load fail loudly instead of silently producing a
corrupt model:

1. **Tensor-numel conservation.** After the remap, the loader asserts the
   total element count per section (UNet 2,567,463,684; CLIP-L
   123,060,480; CLIP-bigG 694,659,840; VAE 83,653,863 — the SDXL Base 1.0
   targets). A remap that drops or duplicates tensors raises a typed
   validation error.
2. **Finite checks.** Decoded/rendered outputs are checked for finiteness;
   NaN-poisoned fine-tune weights (poisoned final CLIP layers have been
   observed in the wild) fail here rather than producing black frames.

## Offline parity harness

A GPU/local validation harness ships with the backend:

- **Remap parity**: given a single-file checkpoint and a diffusers-converted
  reference directory, the harness runs the remap and compares every
  remapped tensor against the converted safetensors — key-set equality plus
  bitwise, dtype-normalized equality. Converted directories are parity
  references only; no conversion is run or written.
- **LoRA merge parity**: merges the DMD2 LoRA into the in-flight-loaded UNet
  and checks 858 patched parameters, alpha/rank 0.125, and zero unmatched
  keys.
- **Render smoke**: a small fixed-seed render through the loaded bundle
  (schedules + sampler + TAESD preview), asserting finite, plausible
  output.

The SDXL Base 1.0 catalog entry is exercised end-to-end through this path:
download via the backend's own resolution → in-flight remap load → render.
A second loader path serves folder-layout (diffusers-style) repos — the
format community mirrors publish: the per-component files are fetched and
remapped with the same tensor-equality guarantees, and the converted
reference directories are exactly this layout, so the parity harness applies
directly to both paths.
