"""`POST /geometry` route tests (CPU-only, stubbed service)."""

import base64
import io
import json

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.geometry import GeometryUnavailableError
from mlxdraw_backend.geometry.service import GeometryService, build_prediction


def _png(width: int = 32, height: int = 24, alpha: int = 255) -> bytes:
    buf = io.BytesIO()
    Image.new("RGBA", (width, height), (200, 100, 50, alpha)).save(buf, format="PNG")
    return buf.getvalue()


class StubPredictor:
    """Answers a flat plane at depth 2 and records what the model saw."""

    def __init__(self) -> None:
        self.images: list[np.ndarray] = []
        self.kwargs: list[dict] = []

    def infer(self, image: np.ndarray, **kwargs):
        self.images.append(image)
        self.kwargs.append(kwargs)
        h, w, _ = image.shape
        ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
        points = np.stack([xs / w, ys / h, np.full_like(xs, 2.0)], axis=-1)
        return {
            "points": points,
            "mask": np.ones((h, w), bool),
            "intrinsics": np.array([[1, 0, 0.5], [0, 1, 0.5], [0, 0, 1]], np.float32),
        }


def _client(service) -> TestClient:
    app = create_app(Settings(catalog_live=False, bootstrap_assets=False))
    app.state.geometry = service
    return TestClient(app)


def _post(client: TestClient, png: bytes, params: dict | None = None):
    return client.post(
        "/geometry",
        data={"params": json.dumps(params or {})},
        files={"image": ("sprite.png", png, "image/png")},
    )


def test_answers_typed_arrays_with_defaults():
    predictor = StubPredictor()
    client = _client(GeometryService(loader=lambda: predictor))
    res = _post(client, _png())
    assert res.status_code == 200
    body = res.json()
    assert (body["width"], body["height"]) == (32, 24)
    assert (body["source_width"], body["source_height"]) == (32, 24)
    assert body["intrinsics"][0][2] == 0.5
    points = np.frombuffer(base64.b64decode(body["points"]), dtype="<f2")
    assert points.size == 24 * 32 * 3
    cells = np.frombuffer(base64.b64decode(body["cells"]), dtype=np.uint8)
    assert cells.size == 23 * 31
    assert (cells == 0).all()
    assert predictor.kwargs == [{"resolution_level": 9, "refine_steps": 3}]


def test_model_reads_rgb_while_alpha_classifies_the_mesh():
    predictor = StubPredictor()
    client = _client(GeometryService(loader=lambda: predictor))
    res = _post(client, _png(alpha=0))
    assert res.status_code == 200
    assert predictor.images[0].shape == (24, 32, 3)
    cells = np.frombuffer(base64.b64decode(res.json()["cells"]), dtype=np.uint8)
    assert (cells == 2).all()


def test_params_are_forwarded_and_the_result_is_cached_by_content():
    predictor = StubPredictor()
    client = _client(GeometryService(loader=lambda: predictor))
    png = _png()
    _post(client, png, {"resolution_level": 4, "refine": 0})
    _post(client, png, {"resolution_level": 4, "refine": 0})
    _post(client, png, {"resolution_level": 5, "refine": 0})
    assert [k["resolution_level"] for k in predictor.kwargs] == [4, 5]
    assert predictor.kwargs[0]["refine_steps"] == 0


def test_invalid_params_are_typed_422s():
    client = _client(GeometryService(loader=lambda: StubPredictor()))
    for params in (
        {"resolution_level": 10},
        {"resolution_level": -1},
        {"refine": 99},
        {"refine": "many"},
        {"unknown": 1},
    ):
        res = _post(client, _png(), params)
        assert res.status_code == 422, params
        assert res.json()["error"]["code"] == "invalid_params"


def test_bad_uploads_are_typed_422s():
    client = _client(GeometryService(loader=lambda: StubPredictor()))
    assert _post(client, b"").json()["error"]["code"] == "invalid_params"
    assert _post(client, b"not a png").status_code == 422
    tiny = _post(client, _png(4, 4))
    assert tiny.status_code == 422
    assert "too small" in tiny.json()["error"]["message"]


def test_load_and_run_failures_answer_503():
    def broken():
        raise RuntimeError("no weights")

    res = _post(_client(GeometryService(loader=broken)), _png())
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "geometry_unavailable"

    class Failing:
        def infer(self, image, **kwargs):
            raise ValueError("boom")

    res = _post(_client(GeometryService(loader=lambda: Failing())), _png())
    assert res.status_code == 503


def test_service_error_type_is_mapped_by_the_global_handler():
    class Raising:
        def predict(self, *args):
            raise GeometryUnavailableError("down")

    res = _post(_client(Raising()), _png())
    assert res.status_code == 503


def test_build_prediction_handles_non_finite_points():
    points = np.full((16, 16, 3), 2.0, np.float32)
    points[0, 0] = np.inf
    out = build_prediction(
        points, np.ones((16, 16), bool), np.eye(3), np.full((16, 16), 255, np.uint8)
    )
    assert np.isfinite(out.points.astype(np.float32)).all()
    assert out.cells[0, 0] == 3
