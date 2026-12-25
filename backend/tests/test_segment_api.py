"""`POST /segment` route tests (CPU-only, offline-safe, stubbed service)."""

import base64
import hashlib
import io
import json
from pathlib import Path
from typing import Any, cast

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.segmentation import (
    SegmentationUnavailableError,
    SegmentPrediction,
    SegmentResult,
)


class StubSegmentation:
    """Records predict calls; answers with a canned result or error."""

    def __init__(self, result: SegmentPrediction | None = None, error: Exception | None = None):
        self.result = result
        self.error = error
        self.calls: list[tuple[Image.Image, str, list[tuple[float, float, int]]]] = []
        self.first_candidates: list[int | None] = []
        self.mattes: list[bool] = []

    def predict(
        self,
        image: Image.Image,
        content_sha256: str,
        points: list[tuple[float, float, int]],
        first_candidate: int | None = None,
        matte: bool = False,
    ) -> SegmentPrediction:
        self.mattes.append(matte)
        self.calls.append((image, content_sha256, points))
        self.first_candidates.append(first_candidate)
        if self.error is not None:
            raise self.error
        assert self.result is not None
        return self.result


def _png_bytes(width: int = 8, height: int = 6) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (200, 100, 50)).save(buf, format="PNG")
    return buf.getvalue()


def _result(width: int = 8, height: int = 6) -> SegmentPrediction:
    small = np.zeros((height, width), dtype=np.float32)
    small[2:4, 3:6] = 1.0
    large = np.zeros((height, width), dtype=np.float32)
    large[1:5, 1:7] = 1.0
    return SegmentPrediction(
        candidates=(
            SegmentResult(
                width=width, height=height, coverage=0.125, score=0.6,
                box=(1, 1, 6, 4), mask01=small,
            ),
            SegmentResult(
                width=width, height=height, coverage=0.5, score=0.55,
                box=(0, 0, 8, 6), mask01=large,
            ),
        ),
        chosen=1,
    )


def _points_param(points: list[dict[str, Any]]) -> str:
    import json

    return json.dumps({"points": points})


def _post(client: TestClient, png: bytes | None = None, params: str | None = None) -> Any:
    return client.post(
        "/segment",
        data={"params": params if params is not None else _points_param(
            [{"x": 0.5, "y": 0.5, "label": 1}]
        )},
        files={"image": ("content.png", png if png is not None else _png_bytes(), "image/png")},
    )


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
    app.state.segmentation = StubSegmentation(result=_result())  # swap before use
    return TestClient(app)


def test_segment_returns_mask_crop_and_coverage(client: TestClient):
    res = _post(client)
    assert res.status_code == 200
    body = res.json()
    assert body["width"] == 8
    assert body["height"] == 6
    # the top-level fields are the chosen candidate
    assert body["chosen"] == 1
    assert body["coverage"] == pytest.approx(0.5)
    assert body["crop"] == {"x": 0, "y": 0, "width": 8, "height": 6}
    assert len(body["candidates"]) == 2
    assert body["candidates"][1]["mask_png"] == body["mask_png"]
    assert body["candidates"][0]["coverage"] == pytest.approx(0.125)
    assert body["candidates"][0]["score"] == pytest.approx(0.6)
    assert body["candidates"][0]["crop"] == {"x": 1, "y": 1, "width": 6, "height": 4}
    # the mask data-URL decodes to a grayscale PNG at the image resolution
    assert body["mask_png"].startswith("data:image/png;base64,")
    raw = base64.b64decode(body["mask_png"].split(",", 1)[1])
    mask = Image.open(io.BytesIO(raw))
    assert mask.mode == "L"
    assert mask.size == (8, 6)


def test_segment_passes_points_and_content_hash_to_service(client: TestClient):
    png = _png_bytes()
    params = _points_param(
        [
            {"x": 0.5, "y": 0.5, "label": 1},
            {"x": 0.25, "y": 0.75, "label": 0},
        ]
    )
    _post(client, png=png, params=params)
    stub = cast(Any, client.app).state.segmentation
    image, sha, points = stub.calls[0]
    assert image.size == (8, 6)
    assert sha == hashlib.sha256(png).hexdigest()
    # normalized coords are scaled to the image's pixel space, labels kept
    assert points == [(4.0, 3.0, 1), (2.0, 4.5, 0)]


def test_segment_passes_first_candidate_to_service(client: TestClient):
    point = {"x": 0.5, "y": 0.5, "label": 1}
    _post(client, params=json.dumps({"points": [point, point], "first_candidate": 1}))
    _post(client, params=_points_param([point]))
    stub = cast(Any, client.app).state.segmentation
    assert stub.first_candidates == [1, None]


def test_segment_passes_matte_flag_to_service(client: TestClient):
    point = {"x": 0.5, "y": 0.5, "label": 1}
    _post(client, params=json.dumps({"points": [point], "matte": True}))
    _post(client, params=_points_param([point]))
    stub = cast(Any, client.app).state.segmentation
    assert stub.mattes == [True, False]


def test_segment_rejects_first_candidate_out_of_range(client: TestClient):
    point = {"x": 0.5, "y": 0.5, "label": 1}
    res = _post(client, params=json.dumps({"points": [point], "first_candidate": 3}))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_segment_accepts_include_and_exclude_labels(client: TestClient):
    for label in (0, 1):
        params = _points_param([{"x": 0.5, "y": 0.5, "label": label}])
        res = _post(client, params=params)
        assert res.status_code == 200


def test_segment_rejects_empty_points(client: TestClient):
    res = _post(client, params=_points_param([]))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_segment_rejects_label_out_of_range(client: TestClient):
    res = _post(client, params=_points_param([{"x": 0.5, "y": 0.5, "label": 2}]))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_segment_rejects_point_outside_the_image(client: TestClient):
    for point in (
        {"x": 1.0, "y": 0.5, "label": 1},
        {"x": 0.5, "y": 1.0, "label": 1},
        {"x": -0.1, "y": 0.5, "label": 1},
        {"x": 0.5, "y": 1.4, "label": 0},
    ):
        res = _post(client, params=_points_param([point]))
        assert res.status_code == 422
        assert res.json()["error"]["code"] == "invalid_params"


def test_segment_rejects_undecodable_raster(client: TestClient):
    res = _post(client, png=b"not an image")
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_segment_rejects_empty_upload(client: TestClient):
    res = client.post(
        "/segment",
        data={"params": _points_param([{"x": 0.5, "y": 0.5, "label": 1}])},
        files={"image": ("c.png", b"", "image/png")},
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_segment_rejects_malformed_params(client: TestClient):
    res = client.post(
        "/segment",
        data={"params": '{"points": "way out", "unknown": 1}'},
        files={"image": ("c.png", _png_bytes(), "image/png")},
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def test_runtime_failure_maps_to_typed_503(tmp_path: Path):
    app = create_app(_settings(tmp_path))
    app.state.segmentation = StubSegmentation(error=SegmentationUnavailableError("load failed"))
    client = TestClient(app, raise_server_exceptions=False)
    res = _post(client)
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "segmentation_unavailable"


def test_models_reports_segmentation_support_asset(tmp_path: Path):
    app = create_app(_settings(tmp_path))
    client = TestClient(app)
    res = client.get("/models")
    assert res.status_code == 200
    status = res.json()["support_assets"]
    assert "segmentation" in status
    assert status["segmentation"]["status"] in ("ready", "downloading", "failed", "missing")
    assert status["matting"]["status"] in ("ready", "downloading", "failed", "missing")


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        models_root=tmp_path,
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
