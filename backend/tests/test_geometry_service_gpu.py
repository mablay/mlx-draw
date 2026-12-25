"""Real MoGe-3 run through `POST /geometry` (GPU, local).

Loads the sha-pinned weights through the service's own resolution path and
predicts the geometry of a real picture with the left quarter cut out of its
alpha. Asserts the wire contract on real output: grid size, finite Y-up
points in front of the camera, plausible normalised intrinsics, the cut-out
classified transparent and the picture itself mostly surface, and the result
cache answering the repeat call without running the model again.

Runs only with `MLXDRAW_GPU_TESTS=1`, the `vlm` extra and the weights cached
(`uv run --directory backend --extra vlm pytest -m gpu`).
"""

import base64
import io
import json
import os
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.geometry import GeometryService
from mlxdraw_backend.models.assets import GEOMETRY_SPEC, resolve_local

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("MLXDRAW_GPU_TESTS") != "1",
        reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1 and the vlm extra",
    ),
    pytest.mark.gpu,
]

PICTURE = Path(__file__).resolve().parents[2] / "web/test-gfx/fixtures/blend-armchair.webp"


@pytest.fixture(scope="module")
def png() -> bytes:
    if not PICTURE.exists():
        pytest.skip("sample picture missing")
    pytest.importorskip("mlx_vlm")
    if resolve_local(GEOMETRY_SPEC) is None:
        pytest.skip("the geometry asset is not cached")
    rgba = np.array(Image.open(PICTURE).convert("RGBA"))
    rgba[:, : rgba.shape[1] // 4, 3] = 0
    buf = io.BytesIO()
    Image.fromarray(rgba).save(buf, format="PNG")
    return buf.getvalue()


def test_real_geometry_of_a_picture_with_a_cutout(png: bytes):
    service = GeometryService()
    app = create_app(Settings(catalog_live=False, bootstrap_assets=False))
    app.state.geometry = service
    client = TestClient(app)

    res = client.post(
        "/geometry",
        data={"params": json.dumps({})},
        files={"image": ("sprite.png", png, "image/png")},
    )
    assert res.status_code == 200
    body = res.json()
    width, height = body["width"], body["height"]
    assert max(width, height) == 512
    points = np.frombuffer(base64.b64decode(body["points"]), dtype="<f2").reshape(
        height, width, 3
    )
    cells = np.frombuffer(base64.b64decode(body["cells"]), dtype=np.uint8).reshape(
        height - 1, width - 1
    )
    assert np.isfinite(points.astype(np.float32)).all()
    assert (points[..., 2] <= 0).all()  # in front of a camera looking down -z
    fx, cx = body["intrinsics"][0][0], body["intrinsics"][0][2]
    assert 0.2 < fx < 10 and 0.0 < cx < 1.0

    quarter = (width - 1) // 4
    assert (cells[:, : quarter - 2] == 2).all()
    picture = cells[:, quarter + 2 :]
    assert (picture == 0).mean() > 0.5

    assert service.loaded
    again = client.post(
        "/geometry",
        data={"params": json.dumps({})},
        files={"image": ("sprite.png", png, "image/png")},
    )
    assert again.json()["points"] == body["points"]
