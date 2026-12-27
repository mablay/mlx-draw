"""VLM API route tests (CPU-only, offline-safe, stubbed service)."""

import asyncio
import base64
import io
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.api.routes.vlm import decode_image, describe
from mlxdraw_backend.api.schemas import DescribeRequest
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.vlm import VlmCancelledError, VlmService, VlmUnavailableError


class StubVlm:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []

    def describe(
        self, image: Image.Image, question: str, cancelled: Callable[[], bool]
    ) -> str:
        self.calls.append(("describe", question))
        return "stub answer"

    def caption(self, image: Image.Image, length: str) -> str:
        self.calls.append(("caption", length))
        return "stub caption"


def _png_data_url() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (200, 100, 50)).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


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
    app.state.vlm = StubVlm()  # the real service loads lazily; swap before use
    return TestClient(app)


def test_describe_returns_answer(client: TestClient):
    res = client.post(
        "/describe", json={"image": _png_data_url(), "question": "What is this?"}
    )
    assert res.status_code == 200
    # Identity is additive: a stub without the properties answers with nulls.
    assert res.json() == {"answer": "stub answer", "model": None, "revision": None}
    stub = cast(StubVlm, cast(Any, client.app).state.vlm)
    assert stub.calls == [("describe", "What is this?")]


def test_describe_reports_model_identity(client: TestClient):
    class IdentifiedVlm(StubVlm):
        repo_id = "mlx-community/Qwen3.5-2B-4bit"
        revision = "674aaa7240b91e8012fcad5d791b7dfe5ba90207"

    cast(Any, client.app).state.vlm = IdentifiedVlm()
    res = client.post(
        "/describe", json={"image": _png_data_url(), "question": "What is this?"}
    )
    assert res.status_code == 200
    assert res.json() == {
        "answer": "stub answer",
        "model": "mlx-community/Qwen3.5-2B-4bit",
        "revision": "674aaa7240b91e8012fcad5d791b7dfe5ba90207",
    }


def test_caption_length_variants_reach_the_service(client: TestClient):
    for length in ("short", "normal", "detailed"):
        res = client.post("/caption", json={"image": _png_data_url(), "length": length})
        assert res.status_code == 200
        assert res.json() == {"caption": "stub caption"}
    stub = cast(StubVlm, cast(Any, client.app).state.vlm)
    assert [call[1] for call in stub.calls] == ["short", "normal", "detailed"]


def test_describe_rejects_unknown_fields(client: TestClient):
    res = client.post(
        "/describe",
        json={"image": _png_data_url(), "question": "q", "temperature": 0},
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_describe_rejects_bad_base64(client: TestClient):
    res = client.post("/describe", json={"image": "!!!not base64!!!", "question": "q"})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert "base64" in res.json()["error"]["message"]


def test_describe_rejects_undecodable_raster(client: TestClient):
    junk = base64.b64encode(b"not an image").decode()
    res = client.post("/describe", json={"image": junk, "question": "q"})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_describe_rejects_empty_question(client: TestClient):
    res = client.post("/describe", json={"image": _png_data_url(), "question": ""})
    assert res.status_code == 422


def test_vlm_failure_maps_to_typed_503(tmp_path: Path):
    settings = Settings(
        models_root=tmp_path,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    app = create_app(settings)

    class Failing:
        def describe(
            self, image: Image.Image, question: str, cancelled: Callable[[], bool]
        ) -> str:
            raise VlmUnavailableError("load failed")

    app.state.vlm = Failing()  # type: ignore[assignment]
    client = TestClient(app, raise_server_exceptions=False)
    res = client.post(
        "/describe", json={"image": _png_data_url(), "question": "q"}
    )
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "vlm_unavailable"


def test_describe_stops_when_the_client_goes_away():
    class Slow(StubVlm):
        stopped = False

        def describe(
            self, image: Image.Image, question: str, cancelled: Callable[[], bool]
        ) -> str:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if cancelled():
                    self.stopped = True
                    raise VlmCancelledError
                time.sleep(0.01)
            return "never cancelled"

    vlm = Slow()

    async def is_disconnected() -> bool:
        return True

    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(vlm=vlm)),
        is_disconnected=is_disconnected,
    )
    body = DescribeRequest(image=_png_data_url(), question="q")
    response = asyncio.run(describe(body, cast(Any, request)))
    assert vlm.stopped
    assert getattr(response, "status_code", None) == 499


def test_service_stops_at_the_next_token(monkeypatch: pytest.MonkeyPatch):
    dispatch = pytest.importorskip("mlx_vlm.generate.dispatch")
    prompt_utils = pytest.importorskip("mlx_vlm.prompt_utils")
    produced: list[int] = []
    closed: list[bool] = []

    def stream(*_: Any, **__: Any):
        try:
            for i in range(10):
                produced.append(i)
                yield SimpleNamespace(text="word ")
        finally:
            closed.append(True)

    monkeypatch.setattr(dispatch, "stream_generate", stream)
    monkeypatch.setattr(prompt_utils, "apply_chat_template", lambda *_, **__: "prompt")
    service = VlmService()
    model = cast(Any, service)
    model._model = SimpleNamespace(config={})
    image = Image.new("RGB", (8, 8))
    with pytest.raises(VlmCancelledError):
        service.describe(image, "q", lambda: len(produced) == 3)
    assert produced == [0, 1, 2] and closed == [True]

    # The model is free again and an uncancelled question runs to its end.
    assert service.describe(image, "q") == " ".join(["word"] * 10)


def test_decode_image_accepts_raw_base64_without_data_url():
    data_url = _png_data_url()
    raw = data_url.split(",", 1)[1]
    img = decode_image(raw)
    assert img.size == (8, 8)


def test_models_reports_support_asset_status(client: TestClient):
    res = client.get("/models")
    assert res.status_code == 200
    status = res.json()["support_assets"]
    assert set(status) == {
        "dmd2_lora",
        "taesd_decoder",
        "nsfw_detector",
        "vlm",
        "asr",
        "clip_tokenizers",
        "segmentation",
        "matting",
        "geometry",
        "lama",
        "controlnet",
    }
    assert all(
        s["status"] in ("ready", "downloading", "failed", "missing")
        for s in status.values()
    )
