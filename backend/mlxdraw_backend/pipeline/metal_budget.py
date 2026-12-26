"""Metal memory budget phases for the render process.

The final full-resolution VAE decode is one lazy MLX graph whose late
up-block stages hold several ~1 GB tensors (1024² output) simultaneously
(measured ≈14.5 GB transient peak in fp32), and by default MLX retains
every freed buffer in its cache pool afterwards (~31 GB held after one
1024² render). Two global MLX knobs bound both effects; measured on a
48 GB machine (@doc docs/backend/generation.md#decode-memory):

- memory limit 2 GB: the scheduler reuses buffers instead of
  accumulating them — decode peak ≈7.9 GB, at +0.2 s decode time;
- cache limit 4 GB: the retained pool stays bounded.

Phases, not a one-shot flag: applying the decode limits as a side effect
of the setup encodes (`encode_checked`) left them active during the
sampling loop, where the ≥1MP UNet's transient peak exceeds the 2 GB
limit and every step evicts and re-allocates the Metal buffer pool. The
budget therefore belongs to the decode phase only:

- `apply_decode_budget` — the 2 GB/4 GB limits, called at the top of the
  checked decode entry point;
- `apply_sampling_budget` — restores the MLX defaults, called at render
  entry so a budget left over from any previous job's decode can never
  throttle the next loop. TAESD preview decodes inside the loop run at
  the restored defaults (small net).

The encode runs under its own limit (`encode_budget`), which is lifted again
before sampling starts.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager

import mlx.core as mx

DEFAULT_MEMORY_LIMIT_GB = 2
DEFAULT_CACHE_LIMIT_GB = 4
ENCODE_MEMORY_LIMIT_GB = 1
_GB = 1024 * 1024 * 1024

# MLX defaults, captured at import before any phase function runs. MLX has
# no cache-limit getter; its default cache limit IS the memory limit (see
# `set_cache_limit` docs), so restoring both from the captured memory limit
# reproduces the pristine state exactly.
_DEFAULT_MEMORY_LIMIT = mx.get_memory_limit()


def set_default_limit(limit: int) -> None:
    """Run outside the encode and decode under `limit` bytes instead of MLX's
    own default, as a machine of that size would."""
    global _DEFAULT_MEMORY_LIMIT
    _DEFAULT_MEMORY_LIMIT = limit
    apply_sampling_budget()


def _decode_limits() -> tuple[int, int]:
    memory_gb = int(
        os.environ.get("MLXDRAW_METAL_MEMORY_LIMIT_GB", DEFAULT_MEMORY_LIMIT_GB)
    )
    cache_gb = int(os.environ.get("MLXDRAW_METAL_CACHE_LIMIT_GB", DEFAULT_CACHE_LIMIT_GB))
    return memory_gb * _GB, cache_gb * _GB


def apply_decode_budget() -> None:
    """Set the decode-phase Metal memory/cache limits (2 GB / 4 GB).

    MLX falls back to normal allocation beyond the memory limit — the
    value steers buffer-reuse scheduling, it is not a hard cap. Values
    are GB with env overrides for tuning.
    """
    memory, cache = _decode_limits()
    mx.set_memory_limit(memory)
    mx.set_cache_limit(cache)


@contextmanager
def encode_budget() -> Iterator[None]:
    """Encode under a 1 GB memory limit: half the peak at the same speed."""
    mx.set_memory_limit(ENCODE_MEMORY_LIMIT_GB * _GB)
    mx.set_cache_limit(DEFAULT_CACHE_LIMIT_GB * _GB)
    try:
        yield
    finally:
        apply_sampling_budget()


def apply_sampling_budget() -> None:
    """Restore the MLX defaults for the sampling phase."""
    mx.set_memory_limit(_DEFAULT_MEMORY_LIMIT)
    mx.set_cache_limit(_DEFAULT_MEMORY_LIMIT)
