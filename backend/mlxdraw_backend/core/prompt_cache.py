"""Cache of encoded prompts.

Text encoders are only needed when the prompt or the checkpoint changes, so a
released pair stays released while the same prompt is used again. Encoding is
deterministic, and the arrays are never changed downstream.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable

import mlx.core as mx

# About 0.3 MB per 77 tokens.
CAPACITY = 16

Conditioning = tuple[mx.array, mx.array]


class PromptCache:
    """The last prompts' conditioning, keyed by checkpoint id and prompt."""

    def __init__(self, capacity: int = CAPACITY):
        self.capacity = capacity
        self._entries: OrderedDict[tuple[str, str], Conditioning] = OrderedDict()

    def get_or_encode(
        self, model: str, prompt: str, encode: Callable[[], Conditioning]
    ) -> Conditioning:
        key = (model, prompt)
        entry = self._entries.get(key)
        if entry is None:
            entry = encode()
            mx.eval(*entry)
            self._entries[key] = entry
            if len(self._entries) > self.capacity:
                self._entries.popitem(last=False)
        self._entries.move_to_end(key)
        return entry
