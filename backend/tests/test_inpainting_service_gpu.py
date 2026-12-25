"""Real Big-LaMa fill through `POST /inpaint` (GPU, local, real weights).

Resolves the sha-pinned weights (downloading them once into the HF cache
when absent) and fills holes in synthetic scenes whose right answer is
obvious: a flat colour must stay that colour, and horizontal stripes must
continue across the hole. Also checks that pixels outside the hole come back
exactly and that a one-megapixel fill stays well under two seconds once the
model is loaded.

Runs only with `MLXDRAW_GPU_TESTS=1`
(`MLXDRAW_GPU_TESTS=1 uv run --directory backend pytest -m gpu tests/test_inpainting_service_gpu.py`).
"""

import io
import os
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.assets import LAMA_SPEC, ensure_asset

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("MLXDRAW_GPU_TESTS") != "1",
        reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1",
    ),
    pytest.mark.gpu,
]


@pytest.fixture(scope="module")
def client(tmp_path_factory: pytest.TempPathFactory) -> TestClient:
    ensure_asset(LAMA_SPEC)  # the bootstrapper's job in the running app
    tmp: Path = tmp_path_factory.mktemp("inpaint-gpu")
    settings = Settings(
        models_root=tmp,
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    return TestClient(create_app(settings))


def _png(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def _fill(client: TestClient, rgb: np.ndarray, hole: np.ndarray) -> np.ndarray:
    res = client.post(
        "/inpaint",
        files={
            "image": ("image.png", _png(rgb), "image/png"),
            "mask": ("mask.png", _png(hole.astype(np.uint8) * 255), "image/png"),
        },
    )
    assert res.status_code == 200, res.text
    return np.asarray(Image.open(io.BytesIO(res.content)).convert("RGB"))


def _square_hole(height: int, width: int, box: tuple[int, int, int, int]) -> np.ndarray:
    hole = np.zeros((height, width), dtype=bool)
    x0, y0, x1, y1 = box
    hole[y0:y1, x0:x1] = True
    return hole


def test_a_flat_colour_stays_flat(client: TestClient):
    rgb = np.empty((256, 320, 3), dtype=np.uint8)
    rgb[...] = (120, 80, 40)
    hole = _square_hole(256, 320, (100, 80, 200, 170))
    out = _fill(client, rgb, hole)
    assert np.array_equal(out[~hole], rgb[~hole])
    error = np.abs(out[hole].astype(int) - np.array([120, 80, 40])).max()
    assert error <= 8


def test_horizontal_stripes_continue_across_the_hole(client: TestClient):
    height, width = 288, 384
    rows = (np.arange(height) // 24) % 2 == 0
    rgb = np.where(rows[:, None, None], np.uint8(220), np.uint8(30)).astype(np.uint8)
    rgb = np.broadcast_to(rgb, (height, width, 3)).copy()
    hole = _square_hole(height, width, (140, 60, 240, 230))
    out = _fill(client, rgb, hole)
    gray = out.mean(axis=-1)
    # Rows well inside a stripe (away from stripe edges) keep the stripe's tone.
    for y in range(72, 220, 24):
        light = rows[y + 12]
        value = gray[y + 12, 150:230].mean()
        assert (value > 160) if light else (value < 90), (y, value)


def test_a_megapixel_fill_is_fast_once_loaded(client: TestClient):
    rng = np.random.default_rng(5)
    rgb = (rng.random((1024, 1024, 3)) * 60 + 100).astype(np.uint8)
    hole = _square_hole(1024, 1024, (400, 400, 640, 700))
    _fill(client, rgb[:64, :64], hole[:64, :64] | _square_hole(64, 64, (20, 20, 40, 40)))
    start = time.perf_counter()
    out = _fill(client, rgb, hole)
    assert time.perf_counter() - start < 2.0
    assert np.array_equal(out[~hole], rgb[~hole])
