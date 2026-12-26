"""Qwen3-ASR service: lazy load, serialized calls.

The model resolves through the shared HF cache like every other support
asset: `mlx_audio.stt.load` with the pinned revision picks up the cached
snapshot and downloads on first use when missing. Weights stay in
memory until the memory keeper releases them (core/residency.py).

Transcription is greedy (the runtime's default temperature 0), so repeat
calls on the same recording are deterministic. Calls are serialized: concurrent transcribe requests must not interleave on one model.
"""

from __future__ import annotations

import tempfile
import wave
from pathlib import Path
from typing import Any

from ..core.residency import Holding
from ..models.assets import ASR_REPO, ASR_REVISION, asr_cached

SAMPLE_RATE = 16000  # web transport contract: 16 kHz mono PCM


class AsrUnavailableError(RuntimeError):
    """The ASR model failed to load or transcribe (missing assets, runtime error)."""


class AsrService:
    """Transcribe entry point over Qwen3-ASR."""

    def __init__(self, repo_id: str = ASR_REPO, revision: str = ASR_REVISION):
        self._repo_id = repo_id
        self._revision = revision
        self._model: Any = None
        self.holding = Holding(
            "the speech model",
            weights_gb=0.94,
            work_gb=0.9,
            loaded=lambda: self.loaded,
            drop=self._drop,
        )

    def _drop(self) -> None:
        self._model = None

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def transcribe(self, pcm_bytes: bytes, language: str | None = None) -> str:
        """16 kHz mono 16-bit PCM bytes -> transcribed text.

        `language=None` lets the model auto-detect the language (its default
        behavior); a code like "en" pins the prompt prefix instead.
        """
        with self.holding.use():
            self._ensure_loaded()
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "audio.wav"
                    _write_wav(path, pcm_bytes)
                    result = self._model.generate(
                        str(path), language=language, verbose=False
                    )
            except AsrUnavailableError:
                raise
            except Exception as exc:  # any generation failure is user-facing
                raise AsrUnavailableError(f"ASR transcription failed: {exc}") from exc
        text = result.text.strip()
        if not text:
            raise AsrUnavailableError("ASR produced an empty transcription")
        return text

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        if not asr_cached():
            # Loading would otherwise download the weights inside the request.
            raise AsrUnavailableError("voice prompts are not enabled: the ASR model is not installed")
        from mlx_audio.stt import load

        self.holding.before_load()
        try:
            model = load(self._repo_id, revision=self._revision)
        except Exception as exc:  # any load failure is user-facing
            raise AsrUnavailableError(
                f"ASR load failed for {self._repo_id} @ {self._revision}: {exc}"
            ) from exc
        self._model = model


def _write_wav(path: Path, pcm_bytes: bytes) -> None:
    """Wrap raw 16 kHz mono 16-bit PCM in a throwaway WAV container.

    `wave` only flushes when given the open file object directly (it closes
    files it opened itself), so the outer file is opened for it.
    """
    with open(path, "wb") as f, wave.open(f, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SAMPLE_RATE)
        wav.writeframes(pcm_bytes)
