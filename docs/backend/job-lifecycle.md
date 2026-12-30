# Job Lifecycle

## Single-flight model

One generation job is in flight app-wide. `POST /jobs` returns a job id
immediately; a second submit while a job is active is rejected with 409. The
job manager owns the single state machine that the HTTP/WebSocket surface and
the pipeline both go through, including cancel/submit races.

An accepted job starts at once, unless a helper such as captions is running
and both do not fit in memory
([work at the same time](memory-relief.md#work-at-the-same-time)). It then
waits, without a stream event, and a cancel takes effect immediately.

## Submit: `POST /jobs`

Multipart form:

- `params` — the request JSON described below.
- `extract.png` — the canvas extract for redraw. The client owns producing
  and uploading the extract; the backend owns all downstream geometry
  (feather, mask resize to latent resolution, conditioning) and never
  rescales the submitted dimensions.
- `mask.png` — redraw only: the change mask at exactly the extract's size
  (its alpha, 1 = change). Optional for Refine, where it replaces the
  feathered full-coverage mask; required for Replace
  ([replace](replace.md)).

The size contract ([size-contract](size-contract.md)) enforces /64-aligned
dimensions, so the server's center-crop is always a no-op and the final
image maps 1:1 onto the pending sprite's content surface at exactly the
declared dimensions.

### Params schema

```text
mode            generate | redraw
prompt          string (required, may be empty)
negative        string (may be empty)
seed            concrete uint32 (the frontend resolves seed mode → value;
                the backend stays stateless)
model           checkpoint id from model discovery
lora            { asset_id, strength }
schedule        { steps, kind: normal | exponential,
                  timestep_offset, slope }
width, height   generate mode only: the /64-aligned output dims (also used
                for conditioning time-ids); redraw derives dims from the
                uploaded extract
feather         redraw optional; server default ≈ the app's 10% of the
                extract's min side: mask edge feather px
auto_color      redraw optional boolean, default false: keep the source's
                light and colour (auto-color.md)
variant         redraw optional: refine (the default) keeps the content and
                improves it; replace draws the change mask's area anew and
                rejects feather, start_sigma, auto_color and controlnet
                (replace.md)
controlnet      Refine only, optional: { type: tile, strength, end_at }
                holds the source's layout (refine-controlnet.md).
                strength above 0 up to 1.5; end_at above 0 up to 1, the
                share of the steps it runs in
start_sigma     redraw and exponential only: the schedule's first sigma
                (≥ sigma_max = full denoise; must exceed the floor sigma);
                schedule.steps steps run from it to the floor
preview         { at: [...] } — 1-based step indices to preview at; omitted
                means the default power-of-two cadence below the final step
sfw             optional boolean, default false: screen the redraw source,
                every step's preview and the final image with the NSFW
                detector (sfw-screening.md)
```

The request carries the **full sampler/schedule parameters on the wire** —
the backend hides no preset table. The frontend sends the one tuned schedule
verbatim: exponential @ 8 steps with the tuned end timestep of 20, slope
default 1. Redraw replaces the step count with the effort and adds the
start sigma derived from the retain value.

Images are uploaded as PNG blobs. The size contract (alignment, area
window) is part of the API response so the frontend never guesses it.

## Stream: `WS /jobs/{id}/stream`

One WebSocket per job carries the event sequence:

- `progress {step, total_steps}` — one per UNet step.
- binary preview frames — TAESD-decoded, full-resolution JPEG (~quality 85).
  Kind `0x00` is a preview as rendered; kind `0x02` is a preview the SFW
  screen blurred.
- `done` — the final image. Its `memory` field reports the job's memory
  peaks and what was done to fit the [budget](memory-relief.md#the-budget).
- `error {code, message}` — typed codes for unsupported architecture, bad
  params, size-contract violations, `asset_not_ready` (the job needs the
  ControlNet and it is not downloaded), and `sfw_unavailable` (SFW is on but
  the detector asset is not ready).
- `blocked {code, stage, message}` — SFW screening ended the job (stage
  `source`, `step` or `final`); a terminal event like `done`/`error`/
  `cancelled`, with nothing delivered ([sfw-screening](sfw-screening.md)).

The client may send a cancel message (`{"cancel": true}`); the server
acknowledges with `cancelled`.

### Cancellation

A cancel takes effect between two pieces of work, never inside one: after the
checkpoint load, the LoRA merge, the prompt encoding and the source encoding,
before every denoise step (one UNet forward, evaluated as a whole), before
the final decode, and before the result is sent. So no model is ever left
half loaded or half merged, partial results are discarded, and a following
generation is unaffected. The wait is at most the piece that is running.

## Token counts

Each generation returns the CLIP-L and CLIP-bigG token counts (including
BOS/EOS) for the prompt, so the frontend can show prompt overflow before it
becomes a quality problem. Prompts longer than 77 tokens are handled by
chunked encoding (see [generation](generation.md)).

## Latent cache

Redraw VAE-encodes the extract composite into the conditioning latent the
masked sampler blends against (the mask itself is not encoded — base SDXL
has no concat conditioning path; it is downscaled to latent resolution and
drives the per-step blend, see [generation](generation.md)). The encode is
cached under one entry, keyed by the checkpoint id, the **content hash of
the extract PNG bytes** and the auto-color switch, which encodes the extract
at full contrast ([auto-color](auto-color.md)):

- Changing prompt or seed while keeping the same source extract skips the
  re-encode (~1 s at 1MP).
- The cache key is the content itself, so invalidation is inherent: a
  different extract hashes differently and misses. The cache holds a small
  fixed number of entries (LRU).
- Cache-hit renders are bit-identical to fresh encodes (the encodes are
  deterministic: the posterior mean). Cached arrays are never mutated
  downstream, so sharing one entry across jobs is safe.

Explicitly **not** cached: text-to-image latents (no source raster exists)
and partial denoising trajectories (caching intermediate steps buys nothing
and risks staleness).

The encoded prompt is cached the same way, keyed by the checkpoint id and the
prompt text (the last 16).

## Cancel and lifecycle guarantees

- Submit → job id → stream → `done`/`error`, or a cancelled stream. Every
  path tears the job down cleanly; the next submit always finds the backend
  idle.
- Typed errors never leave the stream in a half-open state: an error event
  closes the job as definitively as `done` does.
