# Generation

## Model bundle

The generation bundle is an explicit dependency-injection object every
pipeline function takes — no global state, no CLI paths:

- **UNet** (fp16) — the denoiser.
- **CLIP-L and CLIP-bigG** text encoders (fp16), with their vendored BPE
  tokenizers.
- **VAE** (fp32 at rest; see the fp16 variant below).
- The DMD2 LoRA, merged into the UNet when requested (see below).

The bundle exposes an explicit materialize step that evaluates every lazy
weight — the "model load" cost after the in-flight checkpoint load.

## Text conditioning

SDXL uses two text encoders; both are fed the full chunked prompt batch:

- **77-token chunking**: every chunk is BOS + up to 75 content tokens + EOS,
  padded to 77 to fit the CLIP positional table. Pad positions trail EOS, so
  the causal mask keeps them out of every content position's output. Chunk
  boundaries are word-agnostic (tokens are already BPE-merged).
- **Positive/negative stacking**: positive rows followed by negative rows in
  one encoder batch; the shorter prompt is padded with empty chunks
  ([BOS, EOS, pad×75]) so both stay stackable. CLIP-L pads with EOS,
  CLIP-bigG pads with 0.
- **Conditioning assembly**: each encoder's `hidden_states[-2]` rows are
  concatenated along the sequence axis; the two encoders' outputs are
  concatenated along the channel axis (2048 cross-attention width). The
  pooled output comes from each prompt's first chunk's EOS. CLIP skip is
  fixed at −2 for both encoders.
- **Documented approximation**: for cfg > 1 with a chunked prompt, batching
  positive/negative into one UNet call approximates separate per-prompt
  calls. The app's sampler runs cfg 1, where the single positive pass is
  exact and the negative pass is skipped.

## DMD2 few-step LoRA

The DMD2 4-step LoRA is merged into the UNet in place:

- Merge math: `delta = down.flatten(1) @ up.flatten(1)` reshaped to the
  weight shape, scaled by `strength × (alpha / rank)`, computed in fp32 and
  cast to the weight dtype before the add. Conv LoRA up-kernels are 1x1, so
  flatten→matmul covers 4D conv weights too.
- MLX↔diffusers key inversion is token-wise (attention projections, GEGLU
  linear1/linear2 halves, mid-block and down/up-sampler mappings).
- **Unmatched LoRA keys raise**; a partial merge never passes silently.
- The DMD2 SDXL asset patches 858 parameters (alpha/rank = 0.125, zero
  unmatched keys); it is UNet-only, so text-encoder strength is a no-op.
- The merged state lives on the resident bundle; eviction and reload start
  pristine, so the next generation merges again.

## Schedules and the sampler

Latents live in raw epsilon space: `x = x0 + eps·sigma`, where `x0` is the
scaled VAE latent (encoder mean × 0.13025 — SDXL latents have no shift).
Text-to-image starts from `x = noise·sqrt(1 + sigma_max²)` on a zero latent.

Sigma tables follow the SDXL epsilon-prediction, discrete 1000-step training
conventions: linear beta schedule 0.00085 → 0.012,
`sigma = sqrt((1 − ᾱ)/ᾱ)`, sigma_min at t=0 and sigma_max at t=999.
`timestep(sigma)` is the nearest log-sigma table index.

Schedule kinds (sigmas appended with a final 0):

- **normal**: timesteps are a linspace from t(sigma_max) to t(sigma_min)
  (i.e. 999 → 0 over `steps` points); sigmas read off the exact table at
  those timesteps (with log-linear interpolation for fractional t).
- **exponential**: log-even sigma spacing,
  `sigma_i = sigma_max · (sigma_end/sigma_max)^(u_i^(1/slope))` with
  `u_i = i/(steps−1)`. An optional `end_timestep` floor (the tuned value is
  20) moves the last UNet call up off the near-clean sigma_min polish pass;
  `slope` bends the degradation toward the offset in log-sigma space
  (slope 1 is plain log-even spacing; slope > 1 drops faster, slope < 1
  lingers at high sigma). A non-positive slope is rejected. Redraw may
  replace sigma_max with a start sigma (below).
- **lcm_uniform**: uniform-timestep LCMScheduler spacing
  (`t = round((k+1)·1000/steps) − 1`, descending) — the DMD2-native
  convention.

Each lcm step:

1. Input scaling: `xc = x / sqrt(sigma² + 1)` (sigma_data = 1).
2. UNet call at the nearest log-sigma table timestep → epsilon.
3. Denoised estimate: `x0 = x − eps·sigma`.
4. Renoise: if the next sigma is > 0, `x = x0 + fresh_noise·sigma_next`;
   otherwise `x = x0` exactly (the final step lands on sigma 0).

cfg is 1: a single positive UNet pass per step.

## Masked redraw conditioning

There is no UNet concat conditioning path for base SDXL (4 latent channels);
Refine comes entirely from a latent noise mask ([Replace](replace.md) differs):

- **Latent blend, input side**: every model call re-derives the unmasked
  region from the composite latent plus the *fixed* seed noise at the
  current sigma, then blends: `x_in = x·mask + (latent_orig + noise·sigma)·(1 − mask)`.
  The fixed noise is the seed noise tensor, not a per-step draw.
- **Output side**: `out = denoised·mask + latent_orig·(1 − mask)` — the
  unmasked region is pinned to the composite latent, restored exactly at
  every step and in the final x0 (bitwise preservation of unmasked regions).
- **Mask geometry**: the mask is bilinear-resized to the pixel size, both
  center-cropped to a multiple of 8 (a no-op under the size contract), and
  the sampler's denoise mask is additionally bilinear-downscaled to latent
  resolution — the per-step blend runs in latent space. The bilinear
  geometry is numpy (half-pixel centers; validated exact against the
  reference bilinear implementation).
- **The mask**: the uploaded change-mask PNG at the extract's size (its
  alpha; padding included; never with a feather), else a full-coverage
  mask with linear inward ramps over the feather px on each edge,
  multiplied in the corners (default ≈ 10% of the extract's min side). The
  sampler predicts composite content in the outer half of every ramp, so
  the render fades into the preserved region.
- **Pixel restore**: after decode and auto-color, the result fades back to
  the exact extract pixels where the mask is below 1/16 (decode drift);
  above it the decode stays, as the latent blend applied the value once.
- **VAE encode**: the deterministic posterior mode (the mean), already in
  raw eps space (mean × 0.13025, no shift). The VAE expects pixels in
  **[−1, 1], not [0, 1]** — feeding [0, 1] loads silently fine but produces
  a systematically too-bright latent (decoded output lifted by ~+0.3 mean:
  washed-out fills and a white halo along feathered edges); the rescale is
  applied on encode.
- **SDXL time ids**: without explicit param conditioning, width/height derive
  from the sampled latent size ×8 and target = original, in the embedder
  order (height, width, crop_h, crop_w, target_height, target_width).

## Redraw start point and effort

- **Start point** (`start_sigma`, exponential only): the schedule's first
  sigma. The initial noising keeps about `1/√(1 + σ²)` of the source's
  signal; the app shows that share as Retain % (default 70 %; also the server default, `σ ≈ 1.02`). Values ≥ sigma_max cap to it (full-denoise
  init); values at or below the floor sigma are rejected.
- **Effort** (`steps`): log-even steps from the start down to the floor —
  more steps add detail; only the start decides how much source survives.
  The app's *auto* effort is what the fixed 8-step schedule has left at that
  start (slope 1: its i-th sigma with `8 − i` steps reproduces it from entry
  i on). Text-to-image uses effort from the full-denoise start; auto is 8.

## Mid-step previews (TAESD)

Each step's x0 is decoded by the TAESD preview decoder for streaming:

- The preview is fed the sampler's x0 **directly**: the preview domain is
  scale 1 / shift 0, the same 0.13025-scaled latent domain the sampler
  already runs in. The raw net output is the image in the [0, 1] convention
  once mapped by `(out + 1)/2`; since it already sits in that range, the
  preview is simply the net output clipped to [0, 1]. Feeding x0 × 0.13025
  (the full-VAE convention) yields a near-flat gray image — a documented
  trap.
- The decoder net: clamp (`tanh(x/3)·3`) → conv(4→64)+ReLU → three blocks →
  ×2 nearest upsample → conv → three blocks → ×2 → conv → three blocks → ×2
  → block → conv(64→3). Each block is conv-relu-conv-relu-conv with an
  identity skip, ReLU-fused.
- Weights come from the HF-published `taesdxl_decoder.safetensors` (read
  directly, no torch) or the converted npz cache; the torch conv layout is
  transposed to MLX's (o, kh, kw, i) on load.
- Previews are encoded as full-resolution JPEG (quality ≈ 85) and pushed as
  binary WebSocket frames.

## VAE precision handling

- The VAE is the pipeline's fp32 component. A runtime speed variant casts it
  to fp16 in memory (~41% faster decode); the pristine fp32 parameter tree is
  kept alongside because an fp16→fp32 re-cast would **not** restore the
  original weights (the cast is lossy). The encode wrapper follows the
  weight dtype so fp32 pixels don't silently promote every encode kernel
  back to fp32.
- **fp16 fallback**: the stock SDXL Base 1.0 VAE overflows fp16 in the
  decoder (NaN output — the reason diffusers' `force_upcast: true` exists).
  Decode therefore runs fp16 first (the fast path) and, on non-finite
  output, restores the pristine fp32 weights, decodes again, and leaves the
  VAE fp32 for the bundle's lifetime. The same VAE also overflows fp16 on
  **encode** (NaN posterior mean — it poisons every masked render), so the
  encode path carries the identical fp16-first / fp32-fallback gate. fp16
  fidelity on identical latents: max|diff| ≈ 2.5e-02, PSNR ≈ 65 dB.
- <a id="decode-memory"></a>**Decode-time memory budget**: the memory/cache
  limits that bound the 1MP fp32 decode peak (~14.5 GB transient) are applied at the top of each
  decode (`apply_decode_budget`) and restored to MLX defaults at every
  render entry (`apply_sampling_budget`) — never left active through a
  sampling loop. The 1MP UNet's transient peak exceeds those limits, so a
  budget carried over from a previous job's decode would evict and
  re-allocate the buffer pool every step (~1.7 s/step vs ~1.0 s). TAESD
  preview decodes inside the loop run at defaults (small net).

## Domain rules and step-boundary semantics

- Every PNG and pixel buffer crossing the API is [0, 1] float; the VAE
  expects [−1, 1] on encode; the MLX `autoencoder.decode` already returns
  [0, 1] (it applies x/2 + 0.5 internally) — decode output is never remapped
  a second time.
- Cancellation is checked at the top of every step; a step is one UNet
  forward eval'd atomically, so cancellation is always at a step boundary.
  A per-step preview hook fires after every model call, and any preview
  decode it schedules is evaluated inside the same step boundary so its
  cost lands in that step's timing.
- Per-step timing is recorded by evaluating eps/x_t explicitly each step —
  otherwise the lazy graph collapses all step time into the final decode.
