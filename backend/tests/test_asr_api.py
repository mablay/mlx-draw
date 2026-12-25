"""ASR API route tests (CPU-only, offline-safe, stubbed service)."""

import base64
import io
import wave
from pathlib import Path
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.api.routes.asr import decode_wav
from mlxdraw_backend.asr import AsrUnavailableError
from mlxdraw_backend.core.settings import Settings


class StubAsr:
    def __init__(self) -> None:
        self.calls: list[tuple[bytes, str | None]] = []

    def transcribe(self, pcm_bytes: bytes, language: str | None = None) -> str:
        self.calls.append((pcm_bytes, language))
        return "stub transcript"


def _wav_data_url(seconds: float = 1.0) -> str:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(b"\x00\x00" * int(16000 * seconds))
    return "data:audio/wav;base64," + base64.b64encode(buf.getvalue()).decode()


def _raw_wav_b64(seconds: float = 1.0) -> str:
    return _wav_data_url(seconds).split(",", 1)[1]


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    settings = Settings(
        models_root=tmp_path,
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    app = create_app(settings)
    app.state.asr = StubAsr()  # the real service loads lazily; swap before use
    return TestClient(app)


def test_transcribe_returns_text(client: TestClient):
    res = client.post(
        "/transcribe", json={"audio": _wav_data_url(), "language": "en"}
    )
    assert res.status_code == 200
    assert res.json() == {"text": "stub transcript"}
    stub = cast(StubAsr, cast(Any, client.app).state.asr)
    assert len(stub.calls) == 1
    pcm, language = stub.calls[0]
    assert pcm == b"\x00\x00" * 16000  # container stripped, raw PCM passed on
    assert language == "en"


def test_transcribe_language_defaults_to_none(client: TestClient):
    res = client.post("/transcribe", json={"audio": _wav_data_url()})
    assert res.status_code == 200
    stub = cast(StubAsr, cast(Any, client.app).state.asr)
    assert stub.calls[0][1] is None


def test_transcribe_rejects_unknown_fields(client: TestClient):
    res = client.post(
        "/transcribe", json={"audio": _wav_data_url(), "hotwords": "x"}
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_transcribe_rejects_bad_base64(client: TestClient):
    res = client.post("/transcribe", json={"audio": "!!!not base64!!!"})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert "base64" in res.json()["error"]["message"]


def test_transcribe_rejects_non_wav_payload(client: TestClient):
    junk = base64.b64encode(b"not an audio file").decode()
    res = client.post("/transcribe", json={"audio": junk})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert "WAV" in res.json()["error"]["message"]


def test_transcribe_rejects_wrong_wav_layout(client: TestClient):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(2)
        wav.setsampwidth(2)
        wav.setframerate(48000)
        wav.writeframes(b"\x00\x00" * 48000)
    res = client.post(
        "/transcribe", json={"audio": base64.b64encode(buf.getvalue()).decode()}
    )
    assert res.status_code == 422
    assert "16000 Hz mono 16-bit" in res.json()["error"]["message"]


def test_transcribe_rejects_empty_audio(client: TestClient):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
    res = client.post(
        "/transcribe", json={"audio": base64.b64encode(buf.getvalue()).decode()}
    )
    assert res.status_code == 422
    assert "empty" in res.json()["error"]["message"]


def test_transcribe_rejects_oversized_audio(client: TestClient):
    res = client.post("/transcribe", json={"audio": _raw_wav_b64(seconds=61.0)})
    assert res.status_code == 422
    assert "60" in res.json()["error"]["message"]


def test_asr_failure_maps_to_typed_503(tmp_path: Path):
    settings = Settings(
        models_root=tmp_path,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    app = create_app(settings)

    class Failing:
        def transcribe(self, pcm_bytes: bytes, language: str | None = None) -> str:
            raise AsrUnavailableError("load failed")

    app.state.asr = Failing()  # type: ignore[assignment]
    client = TestClient(app, raise_server_exceptions=False)
    res = client.post("/transcribe", json={"audio": _wav_data_url()})
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "asr_unavailable"


def test_decode_wav_accepts_raw_base64_without_data_url():
    pcm = decode_wav(_raw_wav_b64())
    assert pcm == b"\x00\x00" * 16000
