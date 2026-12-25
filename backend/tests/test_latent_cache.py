"""Composite-latent cache semantics (CPU-only).

Key discipline: entries are keyed by the checkpoint id plus content hashes
of the submitted blob bytes — identical blobs hit, any byte change misses,
and a different checkpoint misses even on identical blobs. The cache holds
one shared array per key (the sampler never mutates the composite latent),
and eviction is a fixed-entry LRU.
"""

import mlx.core as mx
import numpy as np

from mlxdraw_backend.core.latent_cache import CompositeLatentCache


def _blob(seed: int) -> bytes:
    return bytes([seed % 256] * 64)


def _latent(tag: int):
    return mx.full((1, 4, 4, 4), tag / 255.0, dtype=mx.float32)


def _encoder(calls: list[tuple[str, bytes | None, bytes | None]]):
    """Stub encode: tags the latent with the call index so hits must return
    the first encode's array, never a re-encode."""

    def encode(model: str, extract: bytes | None, mask: bytes | None):
        calls.append((model, extract, mask))
        return _latent(len(calls))

    return encode


def test_identical_blobs_hit_bitwise():
    calls = []
    encode = _encoder(calls)
    cache = CompositeLatentCache()
    extract, mask = _blob(1), _blob(2)
    first, hit1 = cache.get_or_encode("m", extract, mask, lambda: encode("m", extract, mask))
    second, hit2 = cache.get_or_encode("m", extract, mask, lambda: encode("m", extract, mask))
    assert hit1 is False
    assert hit2 is True
    assert len(calls) == 1  # encode ran exactly once
    assert np.asarray(second).tobytes() == np.asarray(first).tobytes()
    assert cache.hits == 1 and cache.misses == 1


def test_changed_extract_or_mask_misses():
    calls = []
    encode = _encoder(calls)
    cache = CompositeLatentCache()
    cache.get_or_encode("m", _blob(1), _blob(2), lambda: encode("m", _blob(1), _blob(2)))
    cache.get_or_encode("m", _blob(3), _blob(2), lambda: encode("m", _blob(3), _blob(2)))
    cache.get_or_encode("m", _blob(1), _blob(9), lambda: encode("m", _blob(1), _blob(9)))
    assert len(calls) == 3
    assert cache.misses == 3


def test_model_id_in_key():
    calls = []
    encode = _encoder(calls)
    cache = CompositeLatentCache()
    extract, mask = _blob(1), _blob(2)
    cache.get_or_encode("a", extract, mask, lambda: encode("a", extract, mask))
    _, hit = cache.get_or_encode("b", extract, mask, lambda: encode("b", extract, mask))
    assert hit is False  # different checkpoint -> different VAE -> fresh encode
    assert len(calls) == 2


def test_none_mask_and_mask_blob_keys_differ():
    calls = []
    encode = _encoder(calls)
    cache = CompositeLatentCache()
    extract = _blob(1)
    cache.get_or_encode("m", extract, None, lambda: encode("m", extract, None))
    _, hit = cache.get_or_encode("m", extract, _blob(2), lambda: encode("m", extract, _blob(2)))
    assert hit is False
    assert len(calls) == 2


def test_lru_cap_evicts_oldest():
    calls = []
    encode = _encoder(calls)
    cache = CompositeLatentCache(capacity=2)
    keys = [_blob(i) for i in range(3)]
    for i, extract in enumerate(keys):
        cache.get_or_encode("m", extract, None, lambda e=extract: encode("m", e, None))
    # keys[0] was evicted by the cap; re-submitting it re-encodes, while
    # keys[2] (most recent) still hits.
    _, hit_old = cache.get_or_encode(
        "m", keys[0], None, lambda: encode("m", keys[0], None)
    )
    _, hit_new = cache.get_or_encode(
        "m", keys[2], None, lambda: encode("m", keys[2], None)
    )
    assert hit_old is False
    assert hit_new is True
    assert cache.misses == 4
    assert len(cache._entries) == 2
