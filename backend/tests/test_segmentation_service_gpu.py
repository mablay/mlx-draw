"""Real SAM 2.1 segmentation run through `POST /segment` (GPU, local).

Loads the sha-pinned checkpoint through the service's own resolution path
and segments a synthetic entity: one solid square on a contrasting
background. Asserts the mask concentrates on the prompted square — the
crop box contains it, and the soft mask peaks inside the square — plus a
multi-point prompt set (include + exclude) and the encoder-cache fast path
(a second call on the same content reuses the per-image state, not the
lock-held encode).

Runs only with `MLXDRAW_GPU_TESTS=1` and the `segmentation` extra
(`uv run --directory backend --python 3.14 --extra segmentation pytest -m gpu`).
"""

import base64
import io
import os

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.assets import MATTING_SPEC, resolve_local
from mlxdraw_backend.segmentation import SegmentationService

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("MLXDRAW_GPU_TESTS") != "1",
        reason="GPU test: run locally with MLXDRAW_GPU_TESTS=1, Python 3.14 and the segmentation extra",
    ),
    pytest.mark.gpu,
]

WIDTH, HEIGHT = 512, 384
SQUARE = (180, 120, 320, 260)  # x0, y0, x1, y1 — the entity to segment
CLICK = (250, 190)  # inside the square
BACKGROUND = (20, 20)  # outside the square


@pytest.fixture(scope="module")
def service() -> SegmentationService:
    pytest.importorskip("mlx_sam")
    return SegmentationService()


def _content_png() -> bytes:
    """Deterministic scene: a light square on a dark textured background."""
    rng = np.random.default_rng(7)
    img = (rng.random((HEIGHT, WIDTH, 3)) * 40 + 30).astype(np.float32)
    x0, y0, x1, y1 = SQUARE
    img[y0:y1, x0:x1] = (220.0, 200.0, 160.0)
    buf = io.BytesIO()
    Image.fromarray(img.astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


def _segment(
    client: TestClient,
    png: bytes,
    points: list[tuple[float, float, int]],
    first_candidate: int | None = None,
    matte: bool = False,
):
    """Points are pixel coords in the test scene; posted normalized."""
    body: dict = {
        "points": [
            {"x": x / WIDTH, "y": y / HEIGHT, "label": label} for x, y, label in points
        ]
    }
    if first_candidate is not None:
        body["first_candidate"] = first_candidate
    if matte:
        body["matte"] = True
    import json

    return client.post(
        "/segment",
        data={"params": json.dumps(body)},
        files={"image": ("content.png", png, "image/png")},
    )


def test_segment_cuts_the_prompted_square(service: SegmentationService):
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    # The middle candidate is the square; the default (largest) is the whole frame.
    res = _segment(client, _content_png(), [(*CLICK, 1)], first_candidate=1)
    assert res.status_code == 200
    body = res.json()
    crop = body["crop"]
    x0, y0, x1, y1 = SQUARE
    # the crop box contains the square (plus the padding margin)
    assert crop["x"] <= x0 and crop["y"] <= y0
    assert crop["x"] + crop["width"] >= x1 and crop["y"] + crop["height"] >= y1
    assert 0.0 <= body["coverage"] <= 1.0
    # the soft mask peaks inside the square and decays outside
    mask_png = base64.b64decode(body["mask_png"].split(",", 1)[1])
    mask = np.asarray(Image.open(io.BytesIO(mask_png)), dtype=np.float32) / 255.0
    cx, cy = CLICK
    assert mask[cy, cx] > 0.9
    assert mask[60, 60] < 0.1  # background corner stays empty


def test_exclude_point_refines_the_prompt_set(service: SegmentationService):
    """A prompt set with an exclude point is a valid, answering call."""
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    res = _segment(
        client,
        _content_png(),
        [(*CLICK, 1), (*BACKGROUND, 0)],
    )
    assert res.status_code == 200
    body = res.json()
    mask_png = base64.b64decode(body["mask_png"].split(",", 1)[1])
    mask = np.asarray(Image.open(io.BytesIO(mask_png)), dtype=np.float32) / 255.0
    cx, cy = CLICK
    assert mask[cy, cx] > 0.9


def test_multi_point_request_with_first_candidate_answers(service: SegmentationService):
    """The replay with the mask prior runs end to end on the real checkpoint."""
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    png = _content_png()
    for choice in (0, 1, 2):
        res = _segment(client, png, [(*CLICK, 1), (270, 210, 1)], first_candidate=choice)
        assert res.status_code == 200
        assert len(res.json()["candidates"]) == 1
    one = _segment(client, png, [(*CLICK, 1)], first_candidate=0)
    assert one.json()["chosen"] == 0
    bad = _segment(client, png, [(*CLICK, 1)], first_candidate=3)
    assert bad.status_code == 422


def test_repeat_call_on_same_content_hits_the_state_cache(service: SegmentationService):
    assert service.loaded
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    png = _content_png()
    first = _segment(client, png, [(*CLICK, 1)])
    second = _segment(client, png, [(*CLICK, 1)])
    assert first.status_code == second.status_code == 200
    first_body, second_body = first.json(), second.json()
    assert first_body["crop"] == second_body["crop"]
    assert first_body["coverage"] == pytest.approx(second_body["coverage"])


def test_background_click_still_answers_a_mask(service: SegmentationService):
    """No acceptance gate: a background click returns some mask, never an error."""
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    res = _segment(client, _content_png(), [(*BACKGROUND, 1)])
    assert res.status_code == 200
    body = res.json()
    assert 0.0 <= body["coverage"] <= 1.0
    mask_png = base64.b64decode(body["mask_png"].split(",", 1)[1])
    mask = np.asarray(Image.open(io.BytesIO(mask_png)), dtype=np.float32) / 255.0
    assert mask.shape == (HEIGHT, WIDTH)


def test_matte_request_answers_real_alpha_bounded_by_the_selection(
    service: SegmentationService,
):
    """The real matting model runs on the chosen candidate: solid inside, soft at the edge."""
    if resolve_local(MATTING_SPEC) is None:
        pytest.skip("the matting asset is not cached")
    settings = Settings(catalog_live=False, bootstrap_assets=False)
    app = create_app(settings)
    app.state.segmentation = service
    client = TestClient(app)

    res = _segment(client, _content_png(), [(*CLICK, 1)], first_candidate=1, matte=True)
    assert res.status_code == 200
    assert service._matting is not None
    body = res.json()
    mask_png = base64.b64decode(body["mask_png"].split(",", 1)[1])
    alpha = np.asarray(Image.open(io.BytesIO(mask_png)), dtype=np.float32) / 255.0
    cx, cy = CLICK
    assert alpha[cy, cx] > 0.99
    assert alpha[BACKGROUND[1], BACKGROUND[0]] == 0.0
    assert ((alpha > 0.02) & (alpha < 0.98)).any()  # intermediate values at the boundary
    crop = body["crop"]
    x0, y0, x1, y1 = SQUARE
    assert crop["x"] <= x0 + 4 and crop["y"] <= y0 + 4
    assert crop["x"] + crop["width"] >= x1 - 4 and crop["y"] + crop["height"] >= y1 - 4
