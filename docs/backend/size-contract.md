# Size Contract

## Ownership

The **frontend owns all generation sizing**: it computes the generation
dimensions and produces compatible extract/mask sizes before submitting. The
backend validates and rejects violations with a typed 422
(`invalid_dimensions`) — never a silent rescale, never a scale-back.

## The contract

- **Any aspect ratio** is accepted.
- **Pixel area between 0.20 and 5.0 MP** (megapixels).
- **Pixel width and height divisible by 64.** The UNet concatenates skip
  connections without resizing, so latent dims must be divisible by 8;
  latents are pixels/8, hence /64 pixels.

With /64-aligned dimensions the backend's center-crop is a no-op, so the
final image maps 1:1 onto the pending sprite's content surface at exactly
the dimensions the frontend declared — no scale-back and no paste-seam
offset.

The frontend keeps its ~1 MP extract/size target (per requirements
[§3](../requirements.md#generation-behavior)) — **the window is the contract, not the UI target**: anything inside
the window is valid regardless of what today's UI produces, and the 5 MP
upper bound is accepted even though no current UI path reaches it.

## Lockstep

The contract lives in one Python validator and one TypeScript helper on the
frontend that mirrors it. Lockstep is pinned by shared fixture dimensions
used by both sides' tests, so the two implementations cannot drift apart: a
frontend-computed size the backend rejects surfaces as a typed 422, never as
silently rescaled pixels.

Fixture dimensions (shared): 1024×1024 (1.0 MP, the UI target), 832×1216 and
1216×832 (~0.96 MP portrait/landscape), 512×512 (0.25 MP, the lowest
/64-aligned square above the floor), 576×384 (0.211 MP, near-minimum area),
3200×1472 (4.49 MP, near-maximum area), 1088×960 (~1.0 MP, non-square).
