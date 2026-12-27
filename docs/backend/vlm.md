# VLM: Describe and Caption

## Endpoints

The same backend process that runs generation also serves the
vision-language model:

- `POST /describe` — image (data-URL or raw base64) + question →
  `{answer, model, revision}`. The model id and its immutable revision
  identify exactly which checkpoint answered; the agent bridge requires
  them for described captures and quality artifacts, while older clients
  may ignore them.
- `POST /caption` — image (data-URL or raw base64) + length variant
  (`short` | `normal` | `detailed`) → `{caption}`.

Both are synchronous request/response calls; a short caption
takes roughly 1.2 s, a description of a one-megapixel image about 2 s. Malformed images answer with a typed 422
(`invalid_params`); a model that fails to load or generate answers with a
typed 503 (`vlm_unavailable`).

## Cancelling a description

A client cancels `/describe` by closing the request. The backend notices
within a tenth of a second and stops the model at the next token; a request
still waiting for its turn, or for the model to load, ends right after that
wait. Reading the picture comes before the first token, takes most of a
description's time, and cannot be interrupted. The model stays loaded. Captions always run to their end.

## Model

- **Qwen3.5-2B (4-bit)** from `mlx-community`, at a pinned revision,
  running on MLX. Weights, tokenizer, processor configuration and chat
  template ship in one snapshot.
- The VLM resolves through the same sha/revision-pinned HF path as every
  other support asset (see [model-management](model-management.md)). The
  setup/dev utility fetches it alongside the other support assets. In the
  app it belongs to an [opt-in feature](features.md);
  until it is installed both endpoints answer `vlm_unavailable`.
  Loading is lazy on first use; the weights then stay in memory
  until they are released ([memory relief](memory-relief.md)).
- The runtime library is pinned (`mlx-vlm`): its Qwen3.5
  implementation is keyed to the checkpoint's weight-key layout, so an
  unpinned upgrade is the main drift risk. A checkpoint revision bump must
  likewise be validated against the pinned runtime before shipping.
- Generation is greedy (temperature 0): repeat calls on the same image
  are deterministic. Calls are serialized behind a lock — concurrent
  describe/caption requests never interleave on the one model.
- `GET /models` reports the VLM's offline cache presence in its
  support-asset status block, alongside the DMD2 LoRA, TAESD decoder, and
  CLIP tokenizer files.

## Input size

The model accepts almost any image size, but its vision encoder's position
grid is 48 x 48 patches of 16 pixels, so its natural input is 768 x 768.

- **Captions** scale a larger image down to that area, keeping its aspect
  ratio; a smaller one stays as it is. They name the same subjects as at one
  megapixel, in about half the time.
- **Describe** reads the image as it is sent, about one megapixel from the
  app. At the smaller size the model judges the medium of some pictures
  wrongly (a photographic scene as a flat illustration), and Expand puts
  that answer into its prompt.

## Prompting

Qwen3.5 is a chat model. Each request is wrapped in the checkpoint's own
chat template: one image placeholder first, then the instruction, with
thinking disabled so answers arrive without a reasoning block.

A fixed system message keeps the model from answering conversationally.
Every answer is only the requested content as plain prose — no preamble,
headings, lists or markdown — because describe answers land verbatim in
the generation prompt field and in sprite names. The message asks for a
dense, comma-separated phrase that names the subject first, and caps every
answer at about 45 words so it fits the image generator's 77-token text
encoder limit. The cap outranks any longer-form request in the user
question, so the app's describe question asks for one dense phrase to
match.

The app's caption lengths map onto fixed instructions:

- `short` asks for the main subject's name in two or three words.
- `normal` asks for a one-sentence description.
- `detailed` asks for a one-paragraph description.

The prompt/length mapping lives in one pure module (testable without the
model); the service only adds image transport and generation.

## Quality gate

Describe answers are only trusted for agent use after a measured gate
against the real model (see [graphics harness](../gfx-test-harness.md)).
A 2B-parameter model is reliable for coarse facts but can state fine
detail wrongly, so its answers are descriptions, never proof.

## Co-residency

The VLM is co-resident with the generation pipeline in one process — one
uvicorn process serves both the SDXL checkpoint stack (UNet + two CLIP
encoders + VAE, heap-resident under the LRU cap) and the
VLM, on Apple Silicon unified memory, with no interference between them.
Measured steady state is ~10.3 GiB active for the whole stack (SDXL
generation + DMD2 LoRA + VLM), well inside the 48 GB budget, and a
determinism probe (same image re-captioned after intervening
generations) returns the identical string.
