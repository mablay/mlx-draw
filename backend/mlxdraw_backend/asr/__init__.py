"""ASR: Qwen3-ASR speech-to-text service (always co-resident)."""

from .service import AsrService, AsrUnavailableError

__all__ = ["AsrService", "AsrUnavailableError"]
