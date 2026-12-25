"""ASR route: `POST /transcribe` (Qwen3-ASR).

Accepts the app's JSON shape — a base64 or data-URL WAV of the mic recording
(16 kHz mono 16-bit PCM, the web transport contract) — and answers
synchronously (single-user local app, no queue). The model loads lazily on
first call and stays resident; load or transcription failures surface as
typed 503 (`asr_unavailable`), malformed audio as typed 422
(`invalid_params`).
"""

from __future__ import annotations

import base64
import binascii
import io
import wave

from fastapi import APIRouter, Request

from ...asr import AsrService
from ..errors import BackendError
from ..schemas import TranscribeRequest, TranscribeResponse

router = APIRouter(tags=["asr"])

# Transport contract with the web recorder: 60 s hard cap, 16 kHz mono 16-bit.
MAX_SECONDS = 60.0
SAMPLE_RATE = 16000


@router.post("/transcribe", response_model=TranscribeResponse)
def transcribe(req: TranscribeRequest, request: Request) -> TranscribeResponse:
    asr: AsrService = request.app.state.asr
    text = asr.transcribe(decode_wav(req.audio), language=req.language)
    return TranscribeResponse(text=text)


def decode_wav(data: str) -> bytes:
    """Data-URL or raw base64 WAV -> raw 16 kHz mono 16-bit PCM frames.

    The ASR service consumes raw PCM; the container is only checked and
    dropped here. Non-WAV payloads, empty recordings, and anything over the
    60 s cap are typed 422s.
    """
    payload = data.split(",", 1)[1] if data.startswith("data:") else data
    try:
        raw = base64.b64decode(payload, validate=False)
    except (binascii.Error, ValueError) as exc:
        raise BackendError(
            "invalid_params", f"audio is not valid base64: {exc}"
        ) from None
    try:
        with wave.open(io.BytesIO(raw), "rb") as wav:
            channels = wav.getnchannels()
            width = wav.getsampwidth()
            rate = wav.getframerate()
            seconds = wav.getnframes() / rate
            if channels != 1 or width != 2 or rate != SAMPLE_RATE:
                raise BackendError(
                    "invalid_params",
                    f"audio must be {SAMPLE_RATE} Hz mono 16-bit PCM WAV "
                    f"(got {rate} Hz, {channels} channel(s), {width * 8}-bit)",
                )
            if seconds <= 0:
                raise BackendError("invalid_params", "audio is empty")
            if seconds > MAX_SECONDS:
                raise BackendError(
                    "invalid_params",
                    f"audio exceeds the {MAX_SECONDS:g} s cap ({seconds:.1f} s)",
                )
            return wav.readframes(wav.getnframes())
    except BackendError:
        raise
    except Exception as exc:  # noqa: BLE001 — any parse failure is a bad upload
        raise BackendError(
            "invalid_params", f"audio is not a decodable WAV: {exc}"
        ) from None
