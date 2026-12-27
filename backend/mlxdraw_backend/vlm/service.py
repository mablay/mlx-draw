"""Qwen3.5-on-MLX service: lazy load, serialized calls.

The model resolves through the shared HF cache like every other support
asset: `mlx_vlm.load` with the pinned revision picks up the cached
snapshot (checkpoint, tokenizer, processor configs and chat template in one
repo) and downloads on first use when missing. Each prompt is wrapped in
the checkpoint's chat template with one image placeholder and thinking
disabled, so answers arrive without a reasoning block. Weights stay in
memory until the memory keeper releases them (core/residency.py).

Generation is greedy (the runtime's default temperature 0), so repeat
calls on the same image are deterministic. Calls are serialized: concurrent describe/caption requests must not interleave on one
model.
"""

from __future__ import annotations

import re
import tempfile
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any

from PIL import Image

from ..core.residency import Holding
from ..models.assets import VLM_REPO, VLM_REVISION, vlm_cached
from .image_size import fit_input
from .prompts import (
    ANSWER_MAX_TOKENS,
    SYSTEM_PROMPT,
    CaptionLength,
    caption_call,
    describe_prompt,
)

# Defensive: a leading (possibly empty) reasoning block is never part of the
# answer, even though the chat template is rendered with thinking disabled.
_THINK_BLOCK = re.compile(r"^\s*<think>.*?</think>", re.DOTALL)


class VlmUnavailableError(RuntimeError):
    """The VLM failed to load or generate (missing assets, runtime error)."""


class VlmCancelledError(Exception):
    """The caller no longer wants the answer."""


def _never() -> bool:
    return False


class VlmService:
    """Describe/caption entry points over the Qwen3.5 VLM."""

    def __init__(self, repo_id: str = VLM_REPO, revision: str = VLM_REVISION):
        self._repo_id = repo_id
        self._revision = revision
        self._model: Any = None
        self._processor: Any = None
        self.holding = Holding(
            "the caption model",
            weights_gb=1.6,
            work_gb=1.2,
            loaded=lambda: self.loaded,
            drop=self._drop,
        )

    def _drop(self) -> None:
        self._model = None
        self._processor = None

    @property
    def loaded(self) -> bool:
        return self._model is not None

    @property
    def repo_id(self) -> str:
        """Pinned HF repo id — the model identity the describe response reports."""
        return self._repo_id

    @property
    def revision(self) -> str:
        """Pinned immutable HF revision — reported alongside the model identity."""
        return self._revision

    def describe(
        self,
        image: Image.Image,
        question: str,
        cancelled: Callable[[], bool] = _never,
    ) -> str:
        """Image + question -> answer text. Raises `VlmCancelledError` at the
        next token once `cancelled` answers true."""
        return self._generate(
            describe_prompt(question), image, ANSWER_MAX_TOKENS, cancelled
        )

    def caption(self, image: Image.Image, length: CaptionLength) -> str:
        """Image + length variant -> caption text.

        Captions read the image at the model's natural input size.
        """
        prompt, max_tokens = caption_call(length)
        return self._generate(prompt, fit_input(image), max_tokens)

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        if not vlm_cached():
            # Loading would otherwise download the weights inside the request.
            raise VlmUnavailableError("captions are not enabled: the VLM is not installed")
        from mlx_vlm.utils import load

        self.holding.before_load()
        try:
            model, processor = load(self._repo_id, revision=self._revision)
        except Exception as exc:  # any load failure is user-facing
            raise VlmUnavailableError(
                f"VLM load failed for {self._repo_id} @ {self._revision}: {exc}"
            ) from exc
        self._model = model
        self._processor = processor

    def _generate(
        self,
        prompt: str,
        image: Image.Image,
        max_tokens: int,
        cancelled: Callable[[], bool] = _never,
    ) -> str:
        """One greedy generation; answers arrive stripped and non-empty.

        The runtime's generate path takes image paths, so the decoded PIL
        image is written to a throwaway PNG per call.
        """
        def stop_if_cancelled() -> None:
            if cancelled():
                raise VlmCancelledError

        with self.holding.use():
            stop_if_cancelled()  # waiting for the turn can take long
            self._ensure_loaded()
            stop_if_cancelled()
            from mlx_vlm.generate.dispatch import stream_generate
            from mlx_vlm.prompt_utils import apply_chat_template

            chat_prompt = apply_chat_template(
                self._processor,
                self._model.config,
                [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": prompt},
                ],
                num_images=1,
                enable_thinking=False,
            )
            if not isinstance(chat_prompt, str):  # only returned for return_messages
                raise VlmUnavailableError("VLM chat template did not render a prompt")

            try:
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "image.png"
                    image.save(path, format="PNG")
                    text = ""
                    stream = stream_generate(
                        self._model,
                        self._processor,
                        chat_prompt,
                        image=[str(path)],
                        max_tokens=max_tokens,
                        verbose=False,
                    )
                    with closing(stream):
                        for result in stream:
                            stop_if_cancelled()
                            text += result.text
            except (VlmUnavailableError, VlmCancelledError):
                raise
            except Exception as exc:  # any generation failure is user-facing
                raise VlmUnavailableError(f"VLM generation failed: {exc}") from exc
        answer = _THINK_BLOCK.sub("", text).strip()
        if not answer:
            raise VlmUnavailableError("VLM produced an empty answer")
        return answer
