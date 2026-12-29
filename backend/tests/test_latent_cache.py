"""Composite-latent cache semantics (CPU-only).

Key discipline: entries are keyed by the checkpoint id, the content hash of
the submitted extract and the auto-color switch — an identical submission
hits, any difference misses. The cache holds one shared array per key (the
sampler never mutates the composite latent), and eviction is a fixed-entry
LRU.
"""

from collections.abc import Callable

import mlx.core as mx
import numpy as np

from mlxdraw_backend.core.latent_cache import CompositeLatentCache


def _blob(seed: int) -> bytes:
    return bytes([seed % 256] * 64)


def _encoder() -> tuple[list[int], Callable[[], mx.array]]:
    """Stub encode: tags the latent with the call index so hits must return
    the first encode's array, never a re-encode."""
    calls: list[int] = []

    def encode() -> mx.array:
        calls.append(len(calls) + 1)
        return mx.full((1, 4, 4, 4), calls[-1] / 255.0, dtype=mx.float32)

    return calls, encode


def test_identical_submission_hits_bitwise():
    calls, encode = _encoder()
    cache = CompositeLatentCache()
    first, hit1 = cache.get_or_encode("m", _blob(1), False, encode)
    second, hit2 = cache.get_or_encode("m", _blob(1), False, encode)
    assert hit1 is False
    assert hit2 is True
    assert len(calls) == 1  # encode ran exactly once
    assert np.asarray(second).tobytes() == np.asarray(first).tobytes()
    assert cache.hits == 1 and cache.misses == 1


def test_changed_model_extract_or_auto_color_misses():
    calls, encode = _encoder()
    cache = CompositeLatentCache()
    cache.get_or_encode("m", _blob(1), False, encode)
    # Another checkpoint has another VAE; auto-color shows it another picture.
    for model, extract, auto_color in (
        ("other", _blob(1), False),
        ("m", _blob(3), False),
        ("m", _blob(1), True),
    ):
        _, hit = cache.get_or_encode(model, extract, auto_color, encode)
        assert hit is False
    assert len(calls) == 4 and cache.misses == 4


def test_lru_cap_evicts_oldest():
    _, encode = _encoder()
    cache = CompositeLatentCache(capacity=2)
    for i in range(3):
        cache.get_or_encode("m", _blob(i), False, encode)
    # The first was evicted by the cap; re-submitting it re-encodes, while
    # the most recent still hits.
    _, hit_old = cache.get_or_encode("m", _blob(0), False, encode)
    _, hit_new = cache.get_or_encode("m", _blob(2), False, encode)
    assert hit_old is False
    assert hit_new is True
    assert cache.misses == 4
    assert len(cache._entries) == 2
