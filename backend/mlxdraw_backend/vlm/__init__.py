"""VLM: Qwen3.5-on-MLX describe/caption service (always co-resident)."""

from .prompts import caption_call, describe_prompt
from .service import CaptionLength, VlmService, VlmUnavailableError

__all__ = [
    "CaptionLength",
    "VlmService",
    "VlmUnavailableError",
    "caption_call",
    "describe_prompt",
]
