"""Live previews: size and noise of the small latent, the turn-taking with
generation jobs, and the WebSocket. No GPU work and no checkpoint."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import mlx.core as mx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core import live_preview as service
from mlxdraw_backend.core.jobs import GenerationParams, Job, JobError, JobManager
from mlxdraw_backend.core.live_preview import LivePreviews
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.pipeline.live_preview import AREA, preview_dims, shrink_noise
from mlxdraw_backend.safety import DetectorUnavailableError

from .stubs import stub_bundle
from .test_sfw_screening import _params

# --- size and noise -----------------------------------------------------------


@pytest.mark.parametrize(
    "width,height", [(1024, 1024), (1152, 896), (896, 1152), (1408, 704), (704, 1408)]
)
def test_preview_dims_keep_area_and_aspect(width: int, height: int):
    small_width, small_height = preview_dims(width, height)
    assert small_width % 32 == 0 and small_height % 32 == 0
    assert small_width < width and small_height < height
    assert small_width * small_height == pytest.approx(AREA, rel=0.15)
    assert small_width / small_height == pytest.approx(width / height, rel=0.15)


@pytest.mark.parametrize("big,small", [((128, 128), (48, 48)), ((112, 144), (44, 56))])
def test_shrunk_noise_is_still_independent_unit_noise(
    big: tuple[int, int], small: tuple[int, int]
):
    noise = mx.array(np.random.default_rng(0).standard_normal((1, *big, 64)).astype(np.float32))
    out = np.array(shrink_noise(noise, *small))
    assert out.shape == (1, *small, 64)
    assert out.mean() == pytest.approx(0, abs=0.02)
    assert out.std() == pytest.approx(1, abs=0.02)
    assert (out[:, 1:] * out[:, :-1]).mean() == pytest.approx(0, abs=0.02)
    assert (out[:, :, 1:] * out[:, :, :-1]).mean() == pytest.approx(0, abs=0.02)


def test_shrunk_noise_keeps_the_coarse_pattern():
    noise = np.random.default_rng(1).standard_normal((1, 96, 96, 4)).astype(np.float32)
    out = np.array(shrink_noise(mx.array(noise), 48, 48))
    averaged = noise.reshape(1, 48, 2, 48, 2, 4).mean(axis=(2, 4)) * 2
    np.testing.assert_allclose(out, averaged, atol=1e-4)


# --- turn-taking and screening ------------------------------------------------


class _Setup:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, scores: list[float]):
        bundle = stub_bundle()
        models = SimpleNamespace(
            get_bundle=lambda _m: bundle,
            resident_bundle=lambda _m: bundle,
            resolve_path=lambda _m: Path("unused"),
        )
        self.jobs = JobManager(models)
        detector: Any = SimpleNamespace(score=lambda _i: scores.pop(0))
        self.jobs.detector_loader = lambda: detector
        self.steps = 0
        self.frames: list[bytes] = []

        def latents(*_args: Any):
            for _ in range(2):
                self.steps += 1
                yield None

        picture = np.full((1, 8, 8, 3), 0.5, np.float32)
        monkeypatch.setattr(service, "preview_latents", latents)
        monkeypatch.setattr(service, "text_conditioning", lambda _b, _p: ())
        monkeypatch.setattr(service, "ensure_asset", lambda _s: Path("unused"))
        monkeypatch.setattr(
            service, "TaesdPreviewer", lambda _p: SimpleNamespace(decode=lambda _x: picture)
        )

    def render(
        self,
        params: GenerationParams,
        outdated: Callable[[], bool] = lambda: False,
        emit: Callable[[bytes], None] | None = None,
    ) -> list[int]:
        LivePreviews(self.jobs).render(params, outdated, emit or self.frames.append)
        return [frame[0] for frame in self.frames]


PARAMS = _params(width=1024, height=1024, sfw=False)


def test_two_steps_send_two_frames(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [])
    assert setup.render(PARAMS) == [0, 0]
    assert setup.frames[0][1:3] == b"\xff\xd8"  # JPEG


def test_newer_text_skips_the_second_step(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [])
    # The newer text arrives while the first step runs.
    assert setup.render(PARAMS, lambda: setup.steps > 0) == [0]
    assert setup.steps == 1


def test_nothing_renders_while_a_job_runs(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [])
    setup.jobs._job = Job("j")
    assert setup.render(PARAMS) == []
    assert setup.steps == 0


def test_a_job_ends_the_preview_after_the_step(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [])

    def emit(frame: bytes) -> None:
        setup.frames.append(frame)
        setup.jobs._job = Job("j")

    assert setup.render(PARAMS, emit=emit) == [0]
    assert setup.steps == 1


def test_sfw_blurs_a_flagged_picture(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [0.6, 0.1])
    assert setup.render(_params(width=1024, height=1024)) == [2, 0]


def test_sfw_without_the_detector_shows_nothing(monkeypatch: pytest.MonkeyPatch):
    setup = _Setup(monkeypatch, [])

    def missing() -> Any:
        raise DetectorUnavailableError("asset not cached and offline")

    setup.jobs.detector_loader = missing
    with pytest.raises(JobError) as err:
        setup.render(_params(width=1024, height=1024))
    assert err.value.code == "sfw_unavailable"
    assert setup.steps == 0 and setup.frames == []


# --- the WebSocket ------------------------------------------------------------


def _message(**over: Any) -> str:
    schedule = {"kind": "exponential", "steps": 4, "timestep_offset": 20, "slope": 1.0}
    return json.dumps({
        "mode": "generate", "model": "m", "prompt": "a cat", "seed": 1,
        "schedule": schedule, "width": 1024, "height": 1024, **over,
    })


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    return TestClient(
        create_app(Settings(models_root=tmp_path, catalog_live=False, bootstrap_assets=False))
    )


def _stub_render(client: TestClient, render: Callable[..., None]) -> None:
    client.app.state.live_previews = SimpleNamespace(render=render)  # type: ignore[attr-defined]


def test_socket_answers_with_frames(client: TestClient):
    _stub_render(client, lambda params, _outdated, emit: emit(b"\x00" + params.prompt.encode()))
    with client.websocket_connect("/live-preview") as ws:
        ws.send_text(_message())
        assert ws.receive_bytes() == b"\x00a cat"
        ws.send_text(_message(prompt="a dog"))
        assert ws.receive_bytes() == b"\x00a dog"


@pytest.mark.parametrize(
    "text", ["", "not json", _message(seed="x"), _message(width=100), _message(mode="redraw")]
)
def test_socket_survives_a_bad_request(client: TestClient, text: str):
    _stub_render(client, lambda _params, _outdated, emit: emit(b"\x00ok"))
    with client.websocket_connect("/live-preview") as ws:
        ws.send_text(text)
        assert ws.receive_json()["type"] == "error"
        ws.send_text(_message())
        assert ws.receive_bytes() == b"\x00ok"


def test_socket_reports_an_unknown_model(client: TestClient):
    with client.websocket_connect("/live-preview") as ws:
        ws.send_text(_message(model="missing"))
        answer = ws.receive_json()
    assert answer["type"] == "error" and answer["message"]


def test_the_newest_request_replaces_the_waiting_ones(client: TestClient):
    started, go_on = threading.Event(), threading.Event()
    rendered: list[str] = []
    noticed: list[bool] = []

    def render(params: GenerationParams, outdated: Callable[[], bool], emit: Any) -> None:
        rendered.append(params.prompt)
        if len(rendered) == 1:
            started.set()
            assert go_on.wait(5)
            noticed.append(outdated())
        emit(b"\x00" + params.prompt.encode())

    _stub_render(client, render)
    with client.websocket_connect("/live-preview") as ws:
        ws.send_text(_message(prompt="a"))
        assert started.wait(5)
        ws.send_text(_message(prompt="ab"))
        ws.send_text(_message(prompt="abc"))
        # A bad request is answered in order: the two before it have arrived.
        ws.send_text("")
        assert ws.receive_json()["type"] == "error"
        go_on.set()
        assert ws.receive_bytes() == b"\x00a"
        assert ws.receive_bytes() == b"\x00abc"
    assert rendered == ["a", "abc"] and noticed == [True]


def test_closing_the_socket_ends_the_preview(client: TestClient):
    started, ended = threading.Event(), threading.Event()

    def render(_params: Any, outdated: Callable[[], bool], _emit: Any) -> None:
        started.set()
        for _ in range(500):
            if outdated():
                ended.set()
                return
            threading.Event().wait(0.01)

    _stub_render(client, render)
    with client.websocket_connect("/live-preview") as ws:
        ws.send_text(_message())
        assert started.wait(5)
    assert ended.wait(5)
