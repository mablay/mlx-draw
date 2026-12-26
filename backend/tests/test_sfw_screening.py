"""SFW screening: the step rule, preview blur, and the job runner wiring.

The detector is a scripted stub and the render call is replaced by a loop that
drives the real hooks, so the policy is exercised without the GPU. The real
detector network is checked against stored reference logits when its asset is
cached.
"""

from __future__ import annotations

import queue
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest

from mlxdraw_backend.core import jobs as jobs_module
from mlxdraw_backend.core.jobs import (
    GenerationParams,
    Job,
    JobError,
    JobManager,
    _run_generation,
    error_payload,
)
from mlxdraw_backend.imaging.pixels import pixels01_to_png
from mlxdraw_backend.models.assets import NSFW_DETECTOR_SPEC, resolve_local
from mlxdraw_backend.pipeline import render as render_module
from mlxdraw_backend.pipeline.render import RenderHooks, Txt2ImgRequest
from mlxdraw_backend.safety import (
    DetectorUnavailableError,
    NsfwBlockedError,
    StepScreener,
    blur_heavily,
)

from .stubs import stub_bundle

# --- policy -------------------------------------------------------------------


def test_one_high_step_then_a_clean_step_does_not_stop():
    rule = StepScreener()
    assert [rule.observe(s) for s in (0.2, 0.9, 0.3, 0.9, 0.1)] == [False] * 5


def test_two_high_steps_in_a_row_stop():
    rule = StepScreener()
    assert [rule.observe(s) for s in (0.2, 0.8, 0.79)] == [False, False, True]


def test_blur_removes_detail_and_keeps_shape():
    rng = np.random.default_rng(0)
    image = rng.random((256, 256, 3), dtype=np.float32)
    blurred = blur_heavily(image)
    assert blurred.shape == image.shape
    assert blurred.std() < image.std() / 4


# --- render hook --------------------------------------------------------------


class _Previewer:
    def __init__(self) -> None:
        self.decodes = 0

    def decode(self, x0: Any) -> np.ndarray:
        self.decodes += 1
        return np.full((8, 8, 3), 0.5, dtype=np.float32)


def _hook(previews: set[int], screen_steps: set[int], scores: list[float]):
    seen: list[tuple[int, bool]] = []
    sent: list[bool] = []
    it = iter(scores)

    def screen(step: int, image: np.ndarray) -> tuple[np.ndarray, bool]:
        score = next(it)
        seen.append((step, score >= 0.5))
        return image, score >= 0.5

    hooks = RenderHooks(
        on_preview=lambda image, hidden: sent.append(hidden),
        screen=screen,
        screen_steps=frozenset(screen_steps),
    )
    previewer = _Previewer()
    hook = render_module._step_hook(hooks, previewer, frozenset(previews), 8)  # type: ignore[arg-type]
    return hook, previewer, seen, sent


def test_step_hook_screens_unpreviewed_steps_and_shares_the_decode():
    hook, previewer, seen, sent = _hook({1, 2, 4}, {1, 2, 3}, [0.1, 0.9, 0.1])
    for i in range(8):
        hook(i, None)  # type: ignore[arg-type]
    assert [s for s, _ in seen] == [1, 2, 3]
    assert sent == [False, True, False]  # steps 1, 2, 4; step 2 hidden
    assert previewer.decodes == 4  # steps 1, 2, 3 and 4, each decoded once


def test_step_hook_without_screen_decodes_only_preview_steps():
    sent: list[bool] = []
    hooks = RenderHooks(on_preview=lambda image, hidden: sent.append(hidden))
    previewer = _Previewer()
    hook = render_module._step_hook(hooks, previewer, frozenset({2}), 4)  # type: ignore[arg-type]
    for i in range(4):
        hook(i, None)  # type: ignore[arg-type]
    assert previewer.decodes == 1 and sent == [False]


# --- job runner ---------------------------------------------------------------


class _Detector:
    """Scores by a script: step previews get their entry, the rest `final`."""

    def __init__(self, steps: list[float], final: float = 0.0, source: float = 0.0):
        self.steps = list(steps)
        self.final = final
        self.source = source
        self.calls = 0

    def score(self, image: Any) -> float:
        arr = np.asarray(image)
        self.calls += 1
        if arr.shape[0] == 8:  # a stub preview
            return self.steps.pop(0)
        return self.source if arr.shape[0] == 16 else self.final


def _params(**over: Any) -> GenerationParams:
    base: dict[str, Any] = {
        "mode": "generate", "model": "m", "prompt": "p", "negative": "", "seed": 1,
        "schedule_kind": "exponential", "steps": 8, "timestep_offset": 20, "slope": 1.0,
        "lora_asset": None, "lora_strength": None, "width": 64, "height": 64, "feather": None,
        "start_sigma": None, "preview_steps": (1, 2, 4), "auto_color": True, "sfw": True,
    }
    base.update(over)
    return GenerationParams(**base)


def _manager(monkeypatch: pytest.MonkeyPatch, detector: Any) -> JobManager:
    bundle = stub_bundle()
    models = SimpleNamespace(get_bundle=lambda _m: bundle, resident_bundle=lambda _m: bundle)
    manager = JobManager(models)
    monkeypatch.setattr(jobs_module, "text_conditioning", lambda _b, _p: ())
    manager.detector_loader = lambda: detector
    monkeypatch.setattr(jobs_module, "TaesdPreviewer", lambda _p: _Previewer())
    monkeypatch.setattr(jobs_module, "ensure_asset", lambda _s: Path("unused"))

    def fake_render(bundle: Any, request: Txt2ImgRequest, previewer: Any, hooks: RenderHooks):
        for i in range(request.steps):
            if hooks.cancel is not None and hooks.cancel():
                raise AssertionError("not cancelled")
            if hooks.on_progress is not None:
                hooks.on_progress(i + 1, request.steps)
            if previewer is not None:
                step = i + 1
                image = previewer.decode(None)
                if hooks.screen is not None and step in hooks.screen_steps:
                    image, hidden = hooks.screen(step, image)
                else:
                    hidden = False
                if step in request.preview_steps and hooks.on_preview is not None:
                    hooks.on_preview(image, hidden)
        return SimpleNamespace(
            image=np.zeros((4, 4, 3), np.float32), token_counts={}, step_seconds=[]
        )

    monkeypatch.setattr(jobs_module, "render_txt2img", fake_render)
    return manager


def _drain(job: Job) -> list[Any]:
    out: list[Any] = []
    while True:
        try:
            out.append(job.events.get_nowait())
        except queue.Empty:
            return out


def _types(events: list[Any]) -> list[str]:
    return [p["type"] if k == "text" else f"frame:{p[0]}" for k, p in events]


def test_flagged_preview_is_blurred_and_the_job_continues(monkeypatch):
    detector = _Detector([0.1, 0.6, 0.1, 0.1, 0.1, 0.1, 0.1])
    manager = _manager(monkeypatch, detector)
    job = Job("j")
    _run_generation(job, _params(), None, manager)
    events = _drain(job)
    frames = [p[0] for k, p in events if k == "bytes"]
    assert frames == [0, 2, 0, 1]  # previews 1, 2 (hidden), 4, then the final
    assert job.state == "done"


def test_single_high_step_does_not_terminate(monkeypatch):
    detector = _Detector([0.1, 0.9, 0.2, 0.9, 0.2, 0.1, 0.1])
    manager = _manager(monkeypatch, detector)
    job = Job("j")
    _run_generation(job, _params(), None, manager)
    assert job.state == "done"


def test_two_high_steps_in_a_row_block(monkeypatch):
    detector = _Detector([0.1, 0.85, 0.9, 0.9, 0.9, 0.9, 0.9])
    manager = _manager(monkeypatch, detector)
    job = Job("j")
    with pytest.raises(NsfwBlockedError) as err:
        _run_generation(job, _params(), None, manager)
    assert err.value.stage == "step"
    events = _drain(job)
    assert "done" not in _types(events)
    assert not any(k == "bytes" and p[0] == 1 for k, p in events)
    assert error_payload(err.value)["code"] == "nsfw_blocked"


def test_flagged_final_is_blocked_and_nothing_is_delivered(monkeypatch):
    detector = _Detector([0.1] * 7, final=0.6)
    manager = _manager(monkeypatch, detector)
    job = Job("j")
    with pytest.raises(NsfwBlockedError) as err:
        _run_generation(job, _params(), None, manager)
    assert err.value.stage == "final"
    assert "done" not in _types(_drain(job))


def test_thread_main_emits_a_blocked_event(monkeypatch):
    detector = _Detector([0.9] * 7)
    manager = _manager(monkeypatch, detector)
    job = Job("j")
    manager._thread_main(job, _params(), None)
    last = _drain(job)[-1]
    assert last[0] == "text" and last[1]["type"] == "blocked"
    assert last[1]["stage"] == "step" and last[1]["code"] == "nsfw_blocked"
    assert job.state == "blocked"


def test_flagged_redraw_source_is_blocked_before_any_step(monkeypatch):
    detector = _Detector([], source=0.9)
    manager = _manager(monkeypatch, detector)
    extract = pixels01_to_png(np.zeros((16, 16, 3), np.float32))
    job = Job("j")
    with pytest.raises(NsfwBlockedError) as err:
        _run_generation(job, _params(mode="redraw", width=None, height=None), extract, manager)
    assert err.value.stage == "source"
    assert _drain(job) == []  # no progress, no frames


def test_missing_detector_fails_closed(monkeypatch):
    manager = _manager(monkeypatch, _Detector([]))

    def missing() -> Any:
        raise DetectorUnavailableError("asset not cached and offline")

    manager.detector_loader = missing
    with pytest.raises(JobError) as err:
        _run_generation(Job("j"), _params(), None, manager)
    assert err.value.code == "sfw_unavailable"


def test_sfw_off_never_touches_the_detector(monkeypatch):
    detector = _Detector([])
    manager = _manager(monkeypatch, detector)
    manager.detector_loader = lambda: pytest.fail("detector loaded with SFW off")
    job = Job("j")
    _run_generation(job, _params(sfw=False), None, manager)
    assert job.state == "done"
    assert detector.calls == 0


# --- the real network ---------------------------------------------------------


# Reference logits come from the published model's own (torch) implementation
# on three seeded random images; tolerated max |difference|: 1e-2 in fp16.


@pytest.mark.skipif(
    resolve_local(NSFW_DETECTOR_SPEC) is None, reason="the detector asset is not cached"
)
def test_mlx_detector_matches_reference_logits():
    import json

    import mlx.core as mx

    from mlxdraw_backend.safety.detector import MlxNsfwScorer, load_detector, preprocess

    fixture = json.loads((Path(__file__).parent / "fixtures" / "nsfw_detector_logits.json").read_text())
    scorer = load_detector()
    assert isinstance(scorer, MlxNsfwScorer)
    for name, expected in fixture.items():
        rng = np.random.default_rng(int(name))
        image = rng.random((96, 80, 3), dtype=np.float32)
        logits = scorer._network(
            mx.array(preprocess(image)[None]).astype(mx.float16)
        ).astype(mx.float32)
        assert np.abs(np.array(logits[0]) - np.array(expected)).max() < 1e-2
