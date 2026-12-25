# Model Management

## Acquisition model

The backend separates checkpoints (user choice) from support assets (no user
choice):

- **SDXL checkpoints** are a user choice in the UI. There is no
  hand-curated checkpoint list: discovery is provenance-first. At catalog
  refresh time the backend asks the Hub once, metadata only, for models
  declaring SDXL base as their lineage; everything else happens locally on
  that response — a structural exclusion list by name (ControlNet family,
  LoRA/adapter, GGUF, VAE, upscaler, CLIP, embeddings) and distillation
  keyword flags. The list itself does no per-file network work; header
  verification is per-entry, on demand, before any download (see
  [Discovery](#discovery)). Fused few-step checkpoints are invisible in
  weight keys — their header is indistinguishable from the base model's —
  so distillation flags are advisory, by keyword in names, tags, or card
  text: the entry shows the matched keyword and stays selectable and
  downloadable, with the usual first-load validation on run. Files with a
  non-SDXL header (VAEs, ControlNets, refiners) are refused at
  verification with a typed error. Single-file checkpoints download
  directly; folder-layout (diffusers-style) repos are supported by a
  second loader path that fetches per-component safetensors files — a repo
  qualifies only when its UNet component is safetensors
  (fp32/fp16/sharded); PyTorch `.bin` pickle components fall back to the
  repo's root-level single-file checkpoint.
- **Support assets** resolve automatically, with no user choice, and are
  pinned by sha256 or revision: the DMD2 4-step LoRA (`tianweiy/DMD2` →
  `dmd2_sdxl_4step_lora_fp16.safetensors`, sha-pinned); the TAESD preview
  decoder (`madebyollin/taesdxl` → `taesdxl_decoder.safetensors` — a plain HF
  safetensors read directly by the MLX loader, not a torch pickle); the NSFW
  detector for SFW mode (`Marqo/nsfw-image-detection-384` →
  `model.safetensors`, 22 MB, sha-pinned; see `sfw-screening.md`); the LaMa
  object-removal model (`mlx-community/LaMa-fp32`, 204 MB, fp32, sha-pinned;
  see [Inpainting](inpainting.md)); the Replace ControlNet
  (`xinsir/controlnet-union-sdxl-1.0`, 2.5 GB, sha-pinned, never downloaded by
  a job); the Qwen3.5 VLM at a pinned revision (weights, tokenizer and chat
  template in one snapshot; see `docs/backend/vlm.md`); and the CLIP-L /
  CLIP-bigG tokenizer files (`vocab.json` + `merges.txt` from
  `openai/clip-vit-large-patch14` and the CLIP-bigG repo — single-file
  checkpoints do not carry tokenizer data, so the in-flight loader needs these
  plain text files; no LFS pin, verified by parsing them at tokenizer build).

Every model the build itself uses is acquired through the same HF path an end
user gets: the support assets through the backend's own resolution path, and
checkpoints through the catalog's install endpoint. There is no copying of
checkpoints from any pre-existing local collection at runtime.

## Downloads

Checkpoint downloads go through `hf_hub_download` into the shared HF cache,
shared by discovery, catalog installs, and support assets. A dropped connection
is retried; a download cut off by a backend stop starts from the beginning. Each catalog candidate carries an expected content hash captured at
verification time from the Hub's file metadata (the LFS sha256; the resolve
endpoint's ETag is a transfer hash, not the content hash); after the
download the file's actual sha256 is compared against that expectation
(xet-backed transfers are additionally integrity-checked by the download
protocol itself). A mismatch deletes the file and raises a typed error, so
a corrupted or substituted file can never load silently. The same hashing
rule guards support assets after download or cache-hit resolution; cache
hits (`try_to_load_from_cache` / `scan_cache_dir`) are free, no network.

### Startup bootstrap

At app creation a daemon thread resolves the core support assets into the HF
cache, sequentially, before first use: DMD2 LoRA, TAESD, NSFW detector, CLIP
tokenizers, SAM 2.1, the matte model and LaMa, about 0.94 GB in total. The
assets of [opt-in features](features.md) follow only when the user
enabled them. Cached assets skip silently — the offline presence
check itself verifies their pins. The CLI logs `downloading X…` and `download
complete / failed` per asset, and the server keeps listening throughout, so an
already functional subset can start generating while assets download.

The thread owns a small per-asset state holder
(`ready` / `downloading` / `failed` / `missing` + error), which the routes
merge with the offline presence check into `GET /models` (see
[Local state](#local-state-get-models)). A failed asset stays failed until
the next backend start, or until the user enables its feature again.
In-flight resolution (`ensure_asset` inside a job) remains the implicit
fallback for the core assets a generation needs. Bootstrap can be disabled
with `MLXDRAW_BOOTSTRAP_ASSETS=0` (tests, offline setups).

## Deletion

`DELETE /models/{id}` removes an installed HF-cache catalog checkpoint and
frees real disk. Only catalog checkpoints installed into the HF cache are
deletable; models-root files are user-managed and answered with a typed
read-only error; support assets are not deletable (they re-download on
demand).

HF cache snapshots symlink into `blobs/`; deleting only the snapshot links
would free nothing. The endpoint therefore removes the snapshot entries and
their (deduplicated) blob targets, then prunes emptied snapshot and repo
directories. It answers with `{ id, freed_bytes }`. Deleting a
heap-resident checkpoint is allowed — memory is unaffected, and the next
resolution raises the typed not-installed error.

## Discovery

The model surface answers four questions with four endpoints, because they
differ in cost, network behavior, and lifecycle (the API table lives in
[overview](overview.md)): what is installed (`GET /models`), what could
be picked (`GET /models/catalog`), whether a candidate is compatible
(`GET /models/catalog/{id}`), and how it gets onto the machine (`POST
/models/catalog/{id}/install`).

### Local state (`GET /models`)

Offline-only local discovery, never a network request:

1. It scans the configurable models root for single-file `.safetensors`
   checkpoints, each classified by reading only its safetensors header
   (8-byte length + JSON header, no tensor bytes) into one of `sdxl`,
   `sdxl-refiner`, `sd1.5`, or `unknown`.
2. It checks the HF cache for catalog entries and reports the installed
   catalog ids so the UI can hide already-downloaded entries without a
   second round-trip.
3. It reports the status of support assets and features for the setup view
   and the Models dialog; support assets are never part of the
   user-selectable model set (see [Acquisition model](#acquisition-model)).

Each discovery record carries a stable id (catalog id, else the filename
stem), filename, absolute path, source (`models_root` or `hf_cache`), size
in bytes, architecture, and the catalog sha256 when known. Files
dropped into the models root flow through the same discovery path.

### Remote candidates (`GET /models/catalog`)

One provenance request to the Hub at refresh time (metadata only, SDXL-base
lineage filter), then everything local on that response: the structural
exclusion list and distillation flags (see
[Acquisition model](#acquisition-model)). No per-file network work at
listing time. The listing also carries each entry's Hub download count for
last month — the popularity signal shown without verification; bundled
snapshot entries have no count. Refresh results are cached in memory and
on disk (TTL), so repeat listings are instant and the last refresh is
served offline; a bundled catalog snapshot is the permanent fallback.

Search and pagination ride on the same endpoint as optional query
parameters and are always served from a live Hub call (the cache serves the
un-searched listing only):

- `search=<text>` — the Hub's own case-insensitive substring match on repo
  ids, combined with the SDXL-lineage filter; every response row still
  runs through the local exclusion/flag pass. Bundled snapshot entries
  whose repo id or title matches are merged in front; when the Hub is
  unreachable the bundled matches are the fallback.
- `cursor=<token>` — the opaque next-page token from a previous response's
  `next_cursor`. The Hub paginates with cursor links, not numeric offsets;
  tokens are single-use and expire, so a failed cursor request retries the
  same query from page 1.

Every response carries `next_cursor` (or `null` when no further page
exists), so the UI can page through more results — with or without a
search — using the same listing endpoint. The un-searched listing's cursor
is captured with the refresh and persisted alongside the cached entries;
like all cursor tokens it is a hint and may be stale after the cache
ages.

### Verification (`GET /models/catalog/{id}`)

Per-entry, on demand, and idempotent: one verified ranged GET reads only
the remote file's safetensors header (no tensor bytes — a few hundred KB)
to confirm the architecture (`sdxl`/`sd1.5`/`unknown`), detect embedded
LoRA/embedding weights, and capture the file's content hash from the
response headers as its download pin. A non-SDXL header refuses the entry
with a typed error before any download starts. The verified content hash
and byte size persist on the disk cache, so the listing reports the size
across restarts. An entry's lifecycle is listed → verified or unsupported
→ installed; installed entries appear in `GET /models`.

### Installation (`POST /models/catalog/{id}/install`)

Explicit, idempotent, and the only path that brings a catalog checkpoint's
weight bytes onto the machine: the verified entry downloads through
`hf_hub_download` into the shared HF cache, and the file is
verified against the verification-time content hash (see
[Downloads](#downloads)). If the entry has not been verified yet, install
performs the verification first, so a non-SDXL header is still refused
before any weight bytes are fetched. Installing an already-installed entry
is a no-op. The call answers at once and the install runs in the background,
one at a time (another entry is refused meanwhile). `GET /models` reports its
bytes or its error, and lists the checkpoint only once it is checked.

## Resolution

Resolving a model id to a file path checks, in order: the models root's
`<id>.safetensors`, then an already-cached catalog snapshot (verified
against the catalog sha256 expectation). An unknown id, or a catalog entry
that is not installed, raises a typed error: job submission never
downloads. Installing is the explicit `POST /models/catalog/{id}/install`
step (see [Installation](#installation-post-modelscatalogidinstall)).

Checkpoints load in flight from the original safetensors on first use and
then stay heap-resident in MLX unified memory; the loading chain, residency
cap, and eviction are described in `docs/backend/checkpoint-loading.md`.
Only SDXL base checkpoints are accepted — `sdxl-refiner`, `sd1.5`, and
unknown layouts are rejected with a typed error before any weight loading
starts.
