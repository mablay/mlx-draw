"""Composite-latent cache for redraw resubmits.

A "tweak prompt/seed, regenerate" loop resubmits the same extract PNG blob
with a changed prompt or seed; the fp16 VAE encode of the composite (~1 s at
1 MP) is pure overhead on that path. Entries are keyed by the checkpoint id
plus the content hashes of the raw submitted blob bytes — the encode is
deterministic in the decoded pixels, so a hit returns a latent
bitwise-identical to a fresh encode, and any byte change in either blob is
an inherent miss (no explicit invalidation).

Fixed-entry LRU cap: one 1024² latent is ~0.25 MB fp32, so the cap bounds
key churn, not memory. The cached array is never mutated downstream — the
sampler reads it per step and derives fresh tensors — so sharing one array
across jobs is safe.
"""

from __future__ import annotations

import hashlib
import threading
from collections import OrderedDict
from collections.abc import Callable

import mlx.core as mx

# Latents are tiny (~0.25 MB fp32 at 1 MP); this cap bounds churn between
# extraction edits, not memory.
CAPACITY = 8
_DIGEST_BYTES = 16


def _digest(blob: bytes | None) -> str:
    if blob is None:
        return "-"
    return hashlib.blake2b(blob, digest_size=_DIGEST_BYTES).hexdigest()


class CompositeLatentCache:
    """LRU memo for VAE-encoded composite latents keyed by submission bytes."""

    def __init__(self, capacity: int = CAPACITY):
        self.capacity = capacity
        self.hits = 0
        self.misses = 0
        self._entries: OrderedDict[tuple[str, str, str], mx.array] = OrderedDict()
        self._lock = threading.Lock()

    def get_or_encode(
        self,
        model: str,
        extract_png: bytes | None,
        mask_png: bytes | None,
        encode: Callable[[], mx.array],
    ) -> tuple[mx.array, bool]:
        """Return the composite latent for these blobs, encoding on a miss.

        The second element reports a cache hit so the caller can surface it
        in the job's done metadata.
        """
        key = (model, _digest(extract_png), _digest(mask_png))
        with self._lock:
            latent = self._entries.get(key)
            if latent is not None:
                self._entries.move_to_end(key)
                self.hits += 1
                return latent, True
        latent = encode()
        mx.eval(latent)
        with self._lock:
            self._entries[key] = latent
            while len(self._entries) > self.capacity:
                self._entries.popitem(last=False)
            self.misses += 1
        return latent, False
