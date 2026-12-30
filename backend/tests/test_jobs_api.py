"""Job-surface API smoke tests (CPU-only, stubbed pipeline).

The JobManager's runner is swapped for a stub that emits synthetic events, so
the transport contract — submit rules, event ordering, single-flight 409,
cancel, error mapping — is exercised without the GPU.
"""

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.api.schemas import JobParams
from mlxdraw_backend.core.job_memory import JobMemory
from mlxdraw_backend.core.jobs import Job, JobError
from mlxdraw_backend.core.memory_budget import Work
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.pipeline.lcm import CancelledGeneration

from .stubs import stub_bundle

VALID_PARAMS: dict[str, Any] = {
    "mode": "generate",
    "model": "stub-checkpoint",
    "prompt": "a cat",
    "negative": "",
    "seed": 7,
    "schedule": {"kind": "normal", "steps": 4, "timestep_offset": 0, "slope": 1.0},
    "width": 1024,
    "height": 1024,
    # preview omitted -> default power-of-two cadence below the final step
}

EXPONENTIAL_8: dict[str, Any] = {
    "kind": "exponential",
    "steps": 8,
    "timestep_offset": 20,
    "slope": 1.0,
}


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
    (tmp_path / "stub-checkpoint.safetensors").write_bytes(b"stub")
    return TestClient(app)


def _install_stub(
    client: TestClient,
    *,
    steps: int = 4,
    previews: set[int] | None = None,
    delay: float = 0.05,
    fail: BaseException | None = None,
) -> None:
    """Stub runner: progress (+ preview frames at `previews`) -> done frame."""
    previews = previews if previews is not None else {1, 2}

    def runner(
        job: Job,
        params: Any,
        extract_png: bytes | None,
        manager: Any,
    ) -> None:
        if fail is not None:
            raise fail
        for step in range(1, steps + 1):
            if job.cancel_event.wait(delay):
                raise CancelledGeneration(f"cancelled before step {step}")
            job.emit_text({"type": "progress", "step": step, "total_steps": steps})
            if step in previews:
                job.emit_frame(b"\x00preview-jpeg")
        job.emit_text(
            {
                "type": "done",
                "token_counts": {"prompt": {"clip_l": 3, "clip_bigg": 3}},
            }
        )
        job.emit_frame(b"\x01final-png")
        job.state = "done"

    cast(Any, client.app).state.jobs.runner = runner


def _submit(client: TestClient, **overrides: Any):
    payload = {**VALID_PARAMS, **overrides}
    return client.post("/jobs", data={"params": json.dumps(payload)})


def _stream_events(client: TestClient, job_id: str, limit: int = 50) -> list[Any]:
    """Collect stream messages until the terminal event (and final frame)."""
    events: list[Any] = []
    with client.websocket_connect(f"/jobs/{job_id}/stream") as ws:
        while len(events) < limit:
            message = ws.receive()
            if "text" in message:
                payload = json.loads(message["text"])
                events.append(payload)
                if payload["type"] == "done":
                    events.append(ws.receive_bytes())
                    return events
                if payload["type"] in ("error", "cancelled"):
                    return events
            elif "bytes" in message:
                events.append(message["bytes"])
    raise AssertionError("stream did not terminate")


def test_an_empty_prompt_runs(client: TestClient):
    _install_stub(client)
    res = _submit(client, prompt="")
    assert res.status_code == 200
    events = _stream_events(client, res.json()["job_id"])
    assert events[-2]["type"] == "done"


@pytest.mark.parametrize(("steps", "status"), [(0, 422), (1, 200), (12, 200), (13, 422)])
def test_the_step_count_is_limited(client: TestClient, steps: int, status: int):
    _install_stub(client, steps=1, delay=0)
    res = _submit(client, schedule={**EXPONENTIAL_8, "steps": steps})
    assert res.status_code == status


def test_a_missing_prompt_is_rejected(client: TestClient):
    params = {k: v for k, v in VALID_PARAMS.items() if k != "prompt"}
    res = client.post("/jobs", data={"params": json.dumps(params)})
    assert res.status_code == 422


def test_submit_and_full_stream(client: TestClient):
    _install_stub(client, steps=4)  # default previews at steps 1, 2
    res = _submit(client)
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"job_id"}
    job_id = body["job_id"]

    events = _stream_events(client, job_id)
    shapes = [
        (e["type"], e.get("step")) if isinstance(e, dict) else ("frame", e)
        for e in events
    ]
    assert shapes == [
        ("progress", 1),
        ("frame", b"\x00preview-jpeg"),
        ("progress", 2),
        ("frame", b"\x00preview-jpeg"),
        ("progress", 3),
        ("progress", 4),
        ("done", None),
        ("frame", b"\x01final-png"),
    ]
    done = events[6]
    assert done["token_counts"] == {"prompt": {"clip_l": 3, "clip_bigg": 3}}

    assert client.get("/health").json()["active_job"] is None


def test_second_submit_409_while_running(client: TestClient):
    _install_stub(client, steps=2, delay=0.4)
    first = _submit(client)
    assert first.status_code == 200
    second = _submit(client)
    assert second.status_code == 409
    body = second.json()["error"]
    assert body["code"] == "job_active"
    assert body["details"]["job_id"] == first.json()["job_id"]

    _stream_events(client, first.json()["job_id"])
    assert client.get("/health").json()["active_job"] is None


def test_cancel_mid_run(client: TestClient):
    _install_stub(client, steps=10, previews=set(), delay=0.3)
    res = _submit(client)
    job_id = res.json()["job_id"]
    with client.websocket_connect(f"/jobs/{job_id}/stream") as ws:
        first = json.loads(ws.receive()["text"])
        assert first == {"type": "progress", "step": 1, "total_steps": 10}
        ws.send_json({"cancel": True})
        terminal = json.loads(ws.receive()["text"])
        assert terminal == {"type": "cancelled"}

    assert client.get("/health").json()["active_job"] is None
    # the cancelled job freed the single slot
    _install_stub(client, steps=1, delay=0.01)
    followup = _submit(client)
    assert followup.status_code == 200
    _stream_events(client, followup.json()["job_id"])


def test_error_event_and_recovery(client: TestClient):
    _install_stub(client, fail=JobError("invalid_params", "boom"))
    res = _submit(client)
    events = _stream_events(client, res.json()["job_id"])
    assert events == [{"type": "error", "code": "invalid_params", "message": "boom"}]

    # the failed job freed the single slot
    _install_stub(client, steps=1, delay=0.01)
    followup = _submit(client)
    assert followup.status_code == 200
    _stream_events(client, followup.json()["job_id"])


def test_unknown_model_404_at_submit(client: TestClient):
    res = _submit(client, model="not-installed")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "model_not_found"


def test_not_installed_catalog_id_404_at_submit(client: TestClient):
    # a catalog id that is not installed is refused offline, never downloaded
    # at submit time (realvisxl-v4.0: not cached on any dev machine here)
    res = _submit(client, model="realvisxl-v4.0")
    assert res.status_code == 404
    body = res.json()["error"]
    assert body["code"] == "model_not_found"
    assert "not installed" in body["message"]


def test_invalid_params_422(client: TestClient):
    # non-/64-aligned dims -> invalid_dimensions
    res = _submit(client, width=1000, height=1024)
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_dimensions"

    # garbage JSON -> invalid_params with per-field details
    res = client.post("/jobs", data={"params": "{not json"})
    assert res.status_code == 422
    body = res.json()["error"]
    assert body["code"] == "invalid_params"
    assert body["details"]["errors"]

    # missing schedule -> invalid_params
    bad = {k: v for k, v in VALID_PARAMS.items() if k != "schedule"}
    res = client.post("/jobs", data={"params": json.dumps(bad)})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"

    # unknown field -> invalid_params
    res = _submit(client, feather=8)
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"

    # preview index at/past the final step -> invalid_params
    res = _submit(client, preview={"at": [4]})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"


def _png(
    width: int, height: int, *, alpha: bool = False, gray: bool = False
) -> bytes:
    """Minimal PNG blob for extract/mask upload tests (header-only dims)."""
    import io

    from PIL import Image

    if gray:
        img = Image.new("L", (width, height), 255)
    else:
        img = Image.new("RGBA" if alpha else "RGB", (width, height), (128, 128, 128))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _submit_files(client: TestClient, **overrides: Any):
    extract = overrides.pop("_extract", None)
    mask = overrides.pop("_mask", None)
    strip = overrides.pop("_strip", None)
    payload = {**VALID_PARAMS, **overrides}
    files = []
    if extract is not None:
        files.append(("extract_png", ("extract.png", extract, "image/png")))
    if mask is not None:
        files.append(("mask_png", ("mask.png", mask, "image/png")))
    if strip is not None:
        files.append(("strip_png", ("strip.png", strip, "image/png")))
    return client.post(
        "/jobs", data={"params": json.dumps(payload)}, files=files or None
    )


def test_redraw_submit_streams_blobs_to_runner(client: TestClient):
    _install_stub(client, steps=4)
    seen: dict[str, Any] = {}

    def runner(
        job: Job, params: Any, extract_png: bytes | None, manager: Any
    ) -> None:
        seen["mode"] = params.mode
        seen["extract"] = extract_png
        seen["feather"] = params.feather
        seen["start_sigma"] = params.start_sigma
        seen["steps"] = params.steps

    cast(Any, client.app).state.jobs.runner = runner
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        feather=None,
        schedule=EXPONENTIAL_8,
        start_sigma=1.0,
        _extract=_png(1024, 1024),
    )
    assert res.status_code == 200
    assert seen["mode"] == "redraw"
    assert seen["extract"] is not None
    # start point and effort are independent: all 8 steps from sigma 1.0
    assert seen["start_sigma"] == 1.0
    assert seen["steps"] == 8


def test_redraw_change_mask_reaches_runner(client: TestClient):
    _install_stub(client, steps=4)
    seen: dict[str, Any] = {}

    def runner(
        job: Job, params: Any, extract_png: bytes | None, manager: Any
    ) -> None:
        seen["mask"] = params.mask_png
        seen["feather"] = params.feather

    cast(Any, client.app).state.jobs.runner = runner
    mask = _png(1024, 1024, gray=True)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        _extract=_png(1024, 1024),
        _mask=mask,
    )
    assert res.status_code == 200
    assert seen["mask"] == mask
    assert seen["feather"] is None


def test_redraw_change_mask_contract_422s(client: TestClient):
    _install_stub(client, steps=4)
    redraw: dict[str, Any] = {"mode": "redraw", "width": None, "height": None}

    # mask dims must equal the extract's
    res = _submit_files(
        client, **redraw, _extract=_png(1024, 1024), _mask=_png(512, 512, gray=True)
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"

    # the mask carries its padding: no feather alongside it
    res = _submit_files(
        client,
        **redraw,
        feather=40,
        _extract=_png(1024, 1024),
        _mask=_png(1024, 1024, gray=True),
    )
    assert res.status_code == 422

    # not a PNG
    res = _submit_files(client, **redraw, _extract=_png(1024, 1024), _mask=b"nope")
    assert res.status_code == 422

    # generate mode rejects the mask
    res = _submit_files(client, _mask=_png(1024, 1024, gray=True))
    assert res.status_code == 422


def test_image_mode_blob_contract_422s(client: TestClient):
    _install_stub(client, steps=4)

    # generate mode rejects blobs
    res = _submit_files(client, _extract=_png(1024, 1024))
    assert res.status_code == 422

    # non-/64-aligned extract -> invalid_dimensions
    res = _submit_files(client, mode="redraw", width=None, height=None, _extract=_png(1000, 1024))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_dimensions"

    # below the 0.2 MP floor -> invalid_dimensions
    res = _submit_files(client, mode="redraw", width=None, height=None, _extract=_png(448, 448))
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_dimensions"

    # start_sigma must exceed the floor sigma (t=20 -> ~0.12)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        schedule=EXPONENTIAL_8,
        start_sigma=0.1,
        _extract=_png(1024, 1024),
    )
    assert res.status_code == 422

    # start_sigma is exponential-only
    res = _submit_files(
        client, mode="redraw", width=None, height=None, start_sigma=1.0, _extract=_png(1024, 1024)
    )
    assert res.status_code == 422

    # start_sigma is redraw-only
    res = _submit(client, schedule=EXPONENTIAL_8, start_sigma=1.0)
    assert res.status_code == 422


def test_lora_strength_conflict_422(client: TestClient):
    models = cast(Any, client.app).state.models
    models._bundles["stub-checkpoint"] = SimpleNamespace(merged_lora=("dmd2", 1.0))
    res = _submit(client, lora={"asset_id": "dmd2", "strength": 0.5})
    assert res.status_code == 422
    body = res.json()["error"]
    assert body["code"] == "invalid_params"
    assert body["details"]["merged"] == {"asset_id": "dmd2", "strength": 1.0}

    # the merged configuration itself is accepted
    _install_stub(client, steps=1, delay=0.01)
    res = _submit(client, lora={"asset_id": "dmd2", "strength": 1.0})
    assert res.status_code == 200
    _stream_events(client, res.json()["job_id"])


def test_lora_remerged_after_checkpoint_eviction(client: TestClient, monkeypatch):
    """Evict a merged checkpoint (LRU cap 2) and bring it back: the fresh UNet
    has no LoRA, so the merge must run again."""
    from mlxdraw_backend.core import jobs as jobs_module

    app_state = cast(Any, client.app).state
    models, jobs = app_state.models, app_state.jobs
    merges: list[object] = []
    monkeypatch.setattr(
        jobs_module, "merge_lora_unet", lambda unet, path, strength: merges.append(unet)
    )
    monkeypatch.setattr(models, "dmd2_lora_path", lambda **_: Path("lora"))
    params = cast(Any, SimpleNamespace(model="a", lora_asset="dmd2", lora_strength=1.0))
    memory = JobMemory(jobs.keeper, jobs.group, 1.0)

    def load(model_id: str) -> Any:
        bundle = stub_bundle()
        models._bundles[model_id] = bundle
        models._evict_overflow()
        return bundle

    first = load("a")
    jobs._ensure_lora(params, first, memory)
    jobs._ensure_lora(params, first, memory)
    assert len(merges) == 1
    assert jobs._merged_lora("a") == ("dmd2", 1.0)

    load("b")
    load("c")  # evicts "a"
    assert jobs._merged_lora("a") is None

    reloaded = load("a")
    jobs._ensure_lora(params, reloaded, memory)
    assert len(merges) == 2
    assert reloaded.merged_lora == ("dmd2", 1.0)


def test_a_job_waiting_for_memory_can_be_cancelled(client: TestClient):
    jobs = cast(Any, client.app).state.jobs
    ran: list[Job] = []
    jobs.runner = lambda job, *_: ran.append(job)
    params = JobParams.model_validate(VALID_PARAMS).to_params()
    with jobs.keeper.gate.admit(Work(1e6)):
        job = jobs.submit(params)
        assert jobs.cancel(job.id)
        assert job.events.get(timeout=5) == ("text", {"type": "cancelled"})
    assert job.state == "cancelled" and ran == []


def test_masked_request_uses_uploaded_change_mask():
    import dataclasses

    from mlxdraw_backend.core.jobs import _masked_request  # pyright: ignore[reportPrivateUsage]
    from mlxdraw_backend.imaging.pixels import mask01_to_png

    params = JobParams.model_validate(
        {**VALID_PARAMS, "mode": "redraw", "width": None, "height": None}
    ).to_params()
    mask = np.zeros((1024, 1024), dtype=np.float32)
    mask[256:768, 256:768] = 1.0
    with_mask = dataclasses.replace(params, mask_png=mask01_to_png(mask))
    request = _masked_request(with_mask, _png(1024, 1024))
    assert np.array_equal(request.mask, mask)
    # a hard mask stays hard: drawn from the first step or never, pasted fully or not at all
    assert request.start_steps is not None
    assert set(np.unique(request.start_steps)) == {0, params.steps}
    assert np.array_equal(request.paste_alpha, mask)

    # without a mask: the full-rect feathered default
    request = _masked_request(params, _png(1024, 1024))
    assert request.mask[512, 512] == 1.0 and request.mask[0, 512] < 0.01
    assert request.start_steps is not None
    assert request.start_steps[64, 64] == 0 and request.start_steps[0, 64] == params.steps - 1
    assert request.paste_alpha[512, 512] == 1.0 and request.paste_alpha[0, 512] < 0.02

    # a mask at the wrong size is a typed error
    small = dataclasses.replace(params, mask_png=mask01_to_png(mask[:512, :512]))
    with pytest.raises(JobError):
        _masked_request(small, _png(1024, 1024))


def test_redraw_auto_color_is_off_unless_requested():
    redraw = {**VALID_PARAMS, "mode": "redraw", "width": None, "height": None}
    assert JobParams.model_validate(redraw).to_params().auto_color is False
    on = JobParams.model_validate({**redraw, "auto_color": True}).to_params()
    assert on.auto_color is True


REDRAW: dict[str, Any] = {**VALID_PARAMS, "mode": "redraw", "width": None, "height": None}


def test_redraw_variant_defaults_to_refine():
    params = JobParams.model_validate(REDRAW).to_params()
    assert params.variant == "refine"


@pytest.mark.parametrize("strip", [None, _png(1024, 1024)])
def test_replace_params_reach_runner(client: TestClient, strip: bytes | None):
    seen: dict[str, Any] = {}

    def runner(
        job: Job, params: Any, extract_png: bytes | None, manager: Any
    ) -> None:
        seen["variant"] = params.variant
        seen["mask"] = params.mask_png
        seen["strip"] = params.strip_png

    cast(Any, client.app).state.jobs.runner = runner
    mask = _png(1024, 1024, gray=True)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        variant="replace",
        _extract=_png(1024, 1024),
        _mask=mask,
        _strip=strip,
    )
    assert res.status_code == 200
    assert seen == {"variant": "replace", "mask": mask, "strip": strip}


@pytest.mark.parametrize(
    ("variant", "strip", "needle"),
    [
        ("refine", _png(1024, 1024, gray=True), "only accepted for the replace variant"),
        ("replace", _png(1024, 512, gray=True), "strip.png is 1024x512, extract.png is 1024x1024"),
        ("replace", b"nope", "strip.png is not a decodable PNG"),
    ],
)
def test_strip_rules_422(client: TestClient, variant: str, strip: bytes, needle: str):
    _install_stub(client)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        variant=variant,
        _extract=_png(1024, 1024),
        _mask=_png(1024, 1024, gray=True),
        _strip=strip,
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert needle in res.json()["error"]["message"]


@pytest.mark.parametrize(
    ("overrides", "needle"),
    [
        ({"feather": 10}, "feather is not accepted for the replace"),
        (
            {"schedule": EXPONENTIAL_8, "start_sigma": 1.0},
            "start_sigma is not accepted for the replace",
        ),
        ({"auto_color": False}, "auto_color is not accepted for the replace"),
        ({"grow": 2}, "grow"),  # the mask carries its margin; no backend growth
    ],
)
def test_replace_param_rules_422(client: TestClient, overrides: dict[str, Any], needle: str):
    _install_stub(client)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        variant="replace",
        **overrides,
        _extract=_png(1024, 1024),
        _mask=_png(1024, 1024, gray=True),
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert needle in json.dumps(res.json())


def test_variant_is_redraw_only_422(client: TestClient):
    _install_stub(client)
    res = _submit(client, variant="refine")
    assert res.status_code == 422
    assert "variant is only accepted in redraw mode" in json.dumps(res.json())


def test_replace_requires_the_mask_upload(client: TestClient):
    _install_stub(client)
    res = _submit_files(
        client,
        mode="redraw",
        width=None,
        height=None,
        variant="replace",
        _extract=_png(1024, 1024),
    )
    assert res.status_code == 422
    assert "mask.png is required for the replace variant" in res.json()["error"]["message"]


def test_replace_job_builds_the_fixed_recipe(client: TestClient, monkeypatch: pytest.MonkeyPatch):
    """The default runner, stubbed below the render: the request carries the
    hole and paste weight read from the mask as is, the repaint control and
    full noise."""
    import mlxdraw_backend.core.jobs as jobs_mod
    from mlxdraw_backend.pipeline.controlnet import CONTROL_TYPE_REPAINT

    manager = cast(Any, client.app).state.jobs
    loads: list[int] = []
    sentinel = object()
    manager.controlnet_loader = lambda: loads.append(1) or sentinel
    seen: dict[str, Any] = {}

    def fake_render(bundle: Any, request: Any, previewer: Any = None, hooks: Any = None):
        seen["request"] = request
        return SimpleNamespace(
            image=request.pixels,
            token_counts={},
            step_seconds=[],
            preservation={"preserved_max_abs_diff": 0.0, "masked_mean_abs_diff": 0.0},
        )

    bundle = stub_bundle()
    monkeypatch.setattr(manager.models, "get_bundle", lambda model: bundle)
    monkeypatch.setattr(jobs_mod, "text_conditioning", lambda bundle, prompt: ())
    monkeypatch.setattr(manager, "_ensure_lora", lambda params, bundle, memory: None)
    monkeypatch.setattr(jobs_mod, "render_img2img", fake_render)
    monkeypatch.setattr(jobs_mod, "encode_composite", lambda bundle, pixels: "latent")

    import io

    from PIL import Image

    mask_img = Image.new("L", (1024, 1024), 0)
    mask_img.paste(64, (396, 396, 604, 604))  # the frontend's fade margin
    mask_img.paste(255, (400, 400, 600, 600))  # the selection
    buf = io.BytesIO()
    mask_img.save(buf, format="PNG")
    for _ in range(2):
        res = _submit_files(
            client,
            mode="redraw",
            width=None,
            height=None,
            variant="replace",
            schedule=EXPONENTIAL_8,
            _extract=_png(1024, 1024),
            _mask=buf.getvalue(),
        )
        assert res.status_code == 200
        events = _stream_events(client, res.json()["job_id"])
        assert events[-2]["type"] == "done"
    request = seen["request"]
    assert loads == [1]  # loaded once, kept
    assert request.start_sigma is None  # full noise, no Retain default
    assert request.auto_color is False
    assert request.control.net is sentinel
    assert list(request.control.control_types) == [CONTROL_TYPE_REPAINT]
    assert request.control.scale == 0.5
    # hole: every mask pixel above 0, solid; paste weight: the mask value
    assert request.mask[500, 500] == 1.0 and request.mask[500, 603] == 1.0
    assert request.mask[500, 604] == 0.0
    assert request.paste_alpha[500, 599] == 1.0
    assert request.paste_alpha[500, 602] == pytest.approx(64 / 255)
    assert request.paste_alpha[500, 604] == 0.0
    # the condition is the extract with the hole black
    cond = np.asarray(request.control.conditions[0])
    assert cond[0, 500, 500].max() == 0.0 and cond[0, 100, 100].max() > 0.0


def _capture_render(manager: Any, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """The default runner without models: what reaches the render and the encode."""
    import mlxdraw_backend.core.jobs as jobs_mod

    seen: dict[str, Any] = {}

    def fake_render(bundle: Any, request: Any, previewer: Any = None, hooks: Any = None):
        seen["request"] = request
        return SimpleNamespace(
            image=request.pixels,
            token_counts={},
            step_seconds=[],
            preservation={"preserved_max_abs_diff": 0.0, "masked_mean_abs_diff": 0.0},
        )

    def fake_encode(bundle: Any, pixels: np.ndarray) -> str:
        seen["encoded"] = pixels
        seen["loaded_at_encode"] = manager._controlnet is not None
        return "latent"

    monkeypatch.setattr(manager.models, "get_bundle", lambda model: stub_bundle())
    monkeypatch.setattr(jobs_mod, "text_conditioning", lambda bundle, prompt: ())
    monkeypatch.setattr(manager, "_ensure_lora", lambda params, bundle, memory: None)
    monkeypatch.setattr(jobs_mod, "render_img2img", fake_render)
    monkeypatch.setattr(jobs_mod, "encode_composite", fake_encode)
    return seen


def _refine(client: TestClient, extract: bytes, **overrides: Any) -> list[Any]:
    res = _submit_files(
        client, mode="redraw", width=None, height=None, _extract=extract, **overrides
    )
    assert res.status_code == 200
    return _stream_events(client, res.json()["job_id"])


TILE: dict[str, Any] = {"type": "tile", "strength": 0.5, "end_at": 0.5}


def _not_downloaded() -> Any:
    from mlxdraw_backend.models.assets import AssetError

    raise AssetError("not downloaded")


def test_refine_without_the_field_never_touches_the_controlnet(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    manager = cast(Any, client.app).state.jobs
    calls: list[int] = []
    manager.controlnet_loader = lambda: calls.append(1) or _not_downloaded()
    seen = _capture_render(manager, monkeypatch)
    events = _refine(client, _png(1024, 1024))
    assert events[-2]["type"] == "done"
    assert calls == []
    assert seen["request"].control is None and seen["request"].start_steps is not None


@pytest.mark.parametrize("auto_color", [False, True])
def test_refine_controlnet_sees_what_the_model_sees(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, auto_color: bool
):
    import io

    from PIL import Image

    from mlxdraw_backend.pipeline.controlnet import CONTROL_TYPE_TILE

    manager = cast(Any, client.app).state.jobs
    loads: list[int] = []
    sentinel = object()
    manager.controlnet_loader = lambda: loads.append(1) or sentinel
    seen = _capture_render(manager, monkeypatch)
    # a hazy picture: auto-color raises its contrast before the model sees it
    ramp = np.linspace(100, 160, 1024).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(np.broadcast_to(ramp[None, :, None], (1024, 1024, 3))).save(buf, "PNG")
    for seed in (1, 2):
        controlnet = {**TILE, "strength": 0.6, "end_at": 0.25}
        events = _refine(
            client, buf.getvalue(), seed=seed, auto_color=auto_color, controlnet=controlnet
        )
        assert events[-2]["type"] == "done"
        if seed == 1:
            assert not seen["loaded_at_encode"]  # read only when sampling starts
    assert loads == [1]  # loaded once, kept
    control = seen["request"].control
    assert control.net is sentinel
    assert list(control.control_types) == [CONTROL_TYPE_TILE]
    assert (control.scale, control.start, control.end) == (0.6, 0.0, 0.25)
    shown = np.asarray(control.conditions[0])
    assert shown.shape == (1, 1024, 1024, 3)
    assert np.array_equal(shown[0], seen["encoded"].astype(np.float32))
    assert bool(np.ptp(shown) > 0.5) is auto_color


def test_refine_with_a_missing_controlnet_is_a_typed_error(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    manager = cast(Any, client.app).state.jobs
    manager.controlnet_loader = _not_downloaded
    seen = _capture_render(manager, monkeypatch)
    last = _refine(client, _png(1024, 1024), controlnet=TILE)[-1]
    assert (last["type"], last["code"]) == ("error", "asset_not_ready")
    assert "union ControlNet" in last["message"] and "Replace" not in last["message"]
    assert "request" not in seen  # never rendered without it


@pytest.mark.parametrize(
    ("overrides", "planned"),
    [({}, False), ({"controlnet": TILE}, True), ({"variant": "replace"}, True)],
)
def test_memory_is_planned_for_the_controlnet_only_when_used(
    client: TestClient, overrides: dict[str, Any], planned: bool
):
    manager = cast(Any, client.app).state.jobs
    params = JobParams.model_validate({**REDRAW, **overrides}).to_params()
    memory = manager.job_memory(params, _png(1024, 1024))
    assert (memory._controlnet is manager._controlnet_holding) is planned


@pytest.mark.parametrize(
    ("steps", "end_at", "covered"),
    [(8, 0.5, 4), (4, 0.5, 2), (5, 0.5, 3), (8, 1.0, 8), (1, 0.1, 1), (12, 0.05, 1)],
)
def test_end_at_is_a_share_of_the_steps(steps: int, end_at: float, covered: int):
    from mlxdraw_backend.core.jobs import _masked_request  # pyright: ignore[reportPrivateUsage]

    params = JobParams.model_validate(
        {
            **REDRAW,
            "schedule": {**EXPONENTIAL_8, "steps": steps},
            "controlnet": {**TILE, "end_at": end_at},
        }
    ).to_params()
    control = _masked_request(params, _png(1024, 1024)).control
    assert control is not None
    assert [control.active(i, steps) for i in range(steps)] == [i < covered for i in range(steps)]


@pytest.mark.parametrize(
    ("overrides", "needle"),
    [
        ({"mode": "generate", "width": 1024, "height": 1024}, "only accepted in redraw mode"),
        ({"variant": "replace"}, "controlnet is not accepted for the replace"),
        ({"controlnet": {**TILE, "type": "depth"}}, "tile"),
        ({"controlnet": {**TILE, "strength": 0}}, "greater than 0"),
        ({"controlnet": {**TILE, "strength": 1.6}}, "less than or equal to 1.5"),
        ({"controlnet": {**TILE, "end_at": 0}}, "greater than 0"),
        ({"controlnet": {**TILE, "end_at": 1.1}}, "less than or equal to 1"),
        ({"controlnet": {"type": "tile"}}, "Field required"),
    ],
)
def test_controlnet_param_rules_422(client: TestClient, overrides: dict[str, Any], needle: str):
    _install_stub(client)
    res = _submit(client, **{**REDRAW, "controlnet": TILE, **overrides})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "invalid_params"
    assert needle in json.dumps(res.json())


@pytest.mark.parametrize("stage", ["load", "lora", "prompt", "encode", "decode", "done"])
def test_cancel_lands_between_two_pieces_of_work(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, stage: str
):
    """A cancel during any piece of work ends the job before the next one,
    and the next job runs normally."""
    import mlxdraw_backend.core.jobs as jobs_mod

    manager = cast(Any, client.app).state.jobs
    order: list[str] = []
    cancel_in: list[str] = [stage]

    def work(name: str, result: Any = None) -> Any:
        order.append(name)
        if name in cancel_in:
            manager._job.cancel_event.set()
        return result

    def fake_render(bundle: Any, request: Any, previewer: Any = None, hooks: Any = None):
        work("decode")  # the last step ran; the decode comes next
        hooks.before_decode()
        work("done")
        return SimpleNamespace(
            image=request.pixels,
            token_counts={},
            step_seconds=[],
            preservation={"preserved_max_abs_diff": 0.0, "masked_mean_abs_diff": 0.0},
        )

    bundle = stub_bundle()
    monkeypatch.setattr(manager.models, "get_bundle", lambda model: work("load", bundle))
    monkeypatch.setattr(manager, "_ensure_lora", lambda *_: work("lora"))
    monkeypatch.setattr(jobs_mod, "text_conditioning", lambda *_: work("prompt", ()))
    monkeypatch.setattr(jobs_mod, "encode_composite", lambda *_: work("encode", "latent"))
    monkeypatch.setattr(jobs_mod, "render_img2img", fake_render)

    def run() -> list[Any]:
        res = _submit_files(
            client, mode="redraw", width=None, height=None, _extract=_png(1024, 1024)
        )
        assert res.status_code == 200
        return _stream_events(client, res.json()["job_id"])

    assert run()[-1] == {"type": "cancelled"}
    assert order[-1] == stage

    cancel_in.clear()
    assert run()[-2]["type"] == "done"
