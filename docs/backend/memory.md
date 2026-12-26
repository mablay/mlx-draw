# GPU Memory

What occupies Apple Silicon unified memory in the backend process, how much
each part takes, and how long it takes to bring a part back after it is
released. All figures were measured on an M4 Pro with 48 GB at one megapixel
(1024 x 1024). Each model was loaded in a fresh process, so its weights
start from an empty MLX heap.

## Budget

MLX reports a recommended GPU working set per machine: 37.4 GB on the 48 GB
machine, about 10.7 GB on a 16 GB Mac. Everything the backend can hold at
once comes to about 24 GB of weights plus a peak of about 4 GB, which fits
the 48 GB machine. A 16 GB Mac cannot hold a checkpoint, a decode and the
models of other features at the same time, so the backend releases what the
current work does not need ([the budget](memory-relief.md#the-budget)).

## Residency today

- Every model loads on first use and stays resident until it is released:
  under memory pressure, to make room for other work, or after a long
  idle time ([memory relief](memory-relief.md)).
- At most two SDXL checkpoints stay resident; loading a third evicts the
  least recently used one
  ([checkpoint residency](checkpoint-loading.md#residency)).
- Weights are opened lazily from the model file and materialize on first
  use, so a load costs file reading plus module construction.

## Resident weights

Active MLX memory after a part's weights are materialized. Load times are
with the model file in the operating system's file cache; a file read from
the SSD adds its size divided by the drive's speed (6.6 GB/s measured on
the 48 GB machine; smaller Macs have slower drives).

| Part | Resident GB | Load from file cache | Extra from SSD |
|---|---|---|---|
| SDXL UNet | 4.78 | 0.14 to 0.79 s | 0.7 s |
| DMD2 merge into the UNet | 0 | 0.41 to 0.61 s | none |
| Text encoder 2 (CLIP bigG) | 1.29 | 0.04 to 0.22 s | 0.2 s |
| Text encoder 1 (CLIP L) | 0.23 | 0.01 to 0.04 s | 0.03 s |
| VAE, full-precision copy | 0.31 | 0.03 s | 0.05 s |
| VAE, half-precision working copy | 0.16 | cast, 0.00 s | none |
| One checkpoint in total | 6.77 | about 1 s | 1.0 s |
| Union ControlNet | 2.34 | 0.95 to 1.0 s | 0.35 s |
| Geometry model (MoGe-3) | 4.66 | 2.3 to 2.5 s | 0.7 s |
| Caption model (Qwen3.5 2B VLM) | 1.60 | 1.4 to 1.7 s | 0.25 s |
| Speech model (Qwen3 ASR) | 0.94 | 0.6 to 0.9 s | 0.15 s |
| Segmentation (SAM 2.1 small) | 0.20 | 0.15 to 0.26 s | 0.03 s |
| Object removal (LaMa) | 0.19 | 0.08 s | 0.03 s |
| Soft matting (ViTMatte small) | 0.10 | 0.05 s | 0.02 s |
| Safety detector | 0.01 | 0.02 s | none |
| Preview decoder (TAESD) | 0.003 | 0.01 s | none |

Notes:

- Reading the checkpoint's header and building its modules takes 0.07 s;
  the weights are read when they materialize.
- The DMD2 LoRA is merged into the UNet in place, so a reloaded UNet pays
  the merge again. The merge runs in small batches: loading and merging peaks
  at 5.9 GB, where merging all at once would hold the UNet twice (10.5 GB).
- The full-precision VAE copy exists for VAEs that overflow in half
  precision ([VAE precision handling](generation.md#vae-precision-handling)).
- The text encoders and the UNet load with the checkpoint, and each can be
  released and read again on its own.

## Encode and decode peaks

Peak MLX memory above the resident weights, second run of two (the first
compiles kernels). The buffer pool is what MLX keeps afterwards for reuse.
The decodes were measured with only the VAE loaded.

| Operation | Memory limit | Peak GB | Seconds | Pool left GB |
|---|---|---|---|---|
| Encode | MLX default | 3.80 | 0.56 | 9.61 |
| Encode | 2 GB | 2.41 | 0.61 | 1.50 |
| Encode | 1 GB | 1.91 | 0.57 | 0.41 |
| Decode | 1 GB | 3.30 | 1.12 | 0.51 |
| Decode | 2 GB (the decode budget) | 4.26 | 1.02 | 1.26 |
| Decode | 4 GB | 4.51 | 0.97 | 3.10 |

- The encode runs under the 1 GB limit. It halves the peak at no measurable
  cost, because MLX then reuses buffers instead of allocating new ones; the
  image is still encoded in one pass.
- MLX compares the limit with all of its memory, the resident weights
  included. With a checkpoint loaded, every limit below its size therefore
  acts the same: the decode peaks at 3.30 GB under 1, 2 and 4 GB alike.
- In full precision, with a checkpoint loaded, the encode peaks at 3.8 GB
  and the decode at 6.6 GB.
- The decode runs under its own memory and cache limits
  ([decode-time memory budget](generation.md#decode-memory)), which are
  restored to MLX defaults before sampling.
- MLX reuses the freed buffers in its pool for later allocations, but other
  processes cannot use that memory until the pool is cleared.
- The sampling loop adds about 1.4 GB at one megapixel, 1.6 GB with the
  ControlNet; encoding the prompt adds less than 0.2 GB.

## Measuring

Measure each part in a fresh process: load and materialize its weights,
then read MLX active memory before and after. For an operation, reset MLX's
peak counter, run it twice, and report the second run's peak above the
memory that was active before it. File-cache and SSD read times differ by
a factor of about four; clear the file cache, or read a file that has not
been read recently, to measure the SSD path.
