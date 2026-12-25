"""`POST /inpaint` route tests (CPU-only, offline-safe, stubbed service)."""

import io
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.api.routes import inpaint as inpaint_route
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.inpainting import InpaintingUnavailableError


class StubInpainting:
    """Records fill calls; fills the hole with one colour, or raises."""

    def __init__(self, error: Exception | None = None):
        self.error = error
        self.calls: list[tuple[np.ndarray, np.ndarray]] = []

    def fill(self, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
        self.calls.append((rgb, hole))
        if self.error is not None:
            raise self.error
        out = rgb.copy()
        out[hole] = (0, 255, 0)
        return out


def _image_png(width: int = 8, height: int = 6, mode: str = "RGB") -> bytes:
    buf = io.BytesIO()
    color = (200, 100, 50, 128) if mode == "RGBA" else (200, 100, 50)
    Image.new(mode, (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def _mask_png(width: int = 8, height: int = 6, box: tuple[int, int, int, int] | None = (2, 1, 5, 4), alpha: bool = False) -> bytes:
    """A hole over `box` (x0, y0, x1, y1): gray, or white with alpha like the app's masks."""
    values = np.zeros((height, width), dtype=np.uint8)
    if box is not None:
        x0, y0, x1, y1 = box
        values[y0:y1, x0:x1] = 255
    buf = io.BytesIO()
    if alpha:
        rgba = np.zeros((height, width, 4), dtype=np.uint8)
        rgba[..., :3] = 255
        rgba[..., 3] = values
        Image.fromarray(rgba, mode="RGBA").save(buf, format="PNG")
    else:
        Image.fromarray(values, mode="L").save(buf, format="PNG")
    return buf.getvalue()


def _post(client: TestClient, image: bytes | None = None, mask: bytes | None = None) -> Any:
    return client.post(
        "/inpaint",
        files={
            "image": ("image.png", image if image is not None else _image_png(), "image/png"),
            "mask": ("mask.png", mask if mask is not None else _mask_png(), "image/png"),
        },
    )


@pytest.fixture()
def stub() -> StubInpainting:
    return StubInpainting()


@pytest.fixture()
def client(tmp_path: Path, stub: StubInpainting) -> TestClient:
    settings = Settings(
        models_root=tmp_path,
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    app = create_app(settings)
    app.state.inpainting = stub
    return TestClient(app)


def _decode(res: Any) -> np.ndarray:
    assert res.headers["content-type"] == "image/png"
    img = Image.open(io.BytesIO(res.content))
    assert img.mode == "RGB"
    return np.asarray(img)


def test_inpaint_returns_the_filled_picture_at_the_uploaded_size(client: TestClient, stub: StubInpainting):
    res = _post(client)
    assert res.status_code == 200
    out = _decode(res)
    assert out.shape == (6, 8, 3)
    assert tuple(out[2, 3]) == (0, 255, 0)
    assert tuple(out[0, 0]) == (200, 100, 50)
    rgb, hole = stub.calls[0]
    assert rgb.dtype == np.uint8 and rgb.shape == (6, 8, 3)
    assert hole.dtype == np.bool_ and int(hole.sum()) == 9


def test_inpaint_reads_an_alpha_mask_and_drops_image_alpha(client: TestClient, stub: StubInpainting):
    res = _post(client, image=_image_png(mode="RGBA"), mask=_mask_png(alpha=True))
    assert res.status_code == 200
    rgb, hole = stub.calls[0]
    assert rgb.shape == (6, 8, 3)
    assert int(hole.sum()) == 9


def test_inpaint_counts_any_nonzero_mask_value_as_hole(client: TestClient, stub: StubInpainting):
    values = np.zeros((6, 8), dtype=np.uint8)
    values[3, 4] = 1
    buf = io.BytesIO()
    Image.fromarray(values, mode="L").save(buf, format="PNG")
    assert _post(client, mask=buf.getvalue()).status_code == 200
    assert int(stub.calls[0][1].sum()) == 1


def test_inpaint_rejects_a_size_mismatch(client: TestClient, stub: StubInpainting):
    res = _post(client, mask=_mask_png(width=7))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert stub.calls == []


def test_inpaint_rejects_an_empty_hole(client: TestClient, stub: StubInpainting):
    res = _post(client, mask=_mask_png(box=None))
    assert res.status_code == 422
    assert "no hole" in res.json()["error"]["message"]
    assert stub.calls == []


@pytest.mark.parametrize("field", ["image", "mask"])
def test_inpaint_rejects_empty_and_undecodable_uploads(client: TestClient, field: str):
    for data in (b"", b"not an image"):
        kwargs = {field: data}
        res = _post(client, **kwargs)
        assert res.status_code == 422
        assert res.json()["error"]["code"] == "invalid_params"


def test_inpaint_rejects_a_picture_over_the_cap(client: TestClient, stub: StubInpainting, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(inpaint_route, "MAX_INPUT_PIXELS", 47)
    res = _post(client)
    assert res.status_code == 422
    assert stub.calls == []


def test_inpaint_unavailable_maps_to_503(client: TestClient, stub: StubInpainting):
    stub.error = InpaintingUnavailableError("the LaMa object-removal model is not downloaded yet")
    res = _post(client)
    assert res.status_code == 503
    body = res.json()["error"]
    assert body["code"] == "inpainting_unavailable"
    assert "not downloaded" in body["message"]
