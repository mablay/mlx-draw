"""Opt-in features: what a start downloads, enabling, progress, the API."""

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import mlxdraw_backend.models.bootstrapper as boot
from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.asr import AsrService, AsrUnavailableError
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models import assets
from mlxdraw_backend.models.features import FEATURES, OPT_IN_ASSETS, EnabledFeatures
from mlxdraw_backend.vlm import VlmService, VlmUnavailableError


@pytest.fixture()
def nothing_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(assets, "cached_snapshot_path", lambda *_a, **_k: None)


def _recording(bootstrapper: boot.SupportAssetBootstrapper) -> list[str]:
    ran: list[str] = []
    bootstrapper._jobs = lambda: {  # type: ignore[method-assign]
        key: (lambda _bar, key=key: ran.append(key)) for key in boot.LABELS
    }
    return ran


def _join(bootstrapper: boot.SupportAssetBootstrapper) -> None:
    thread = bootstrapper._thread
    if thread is not None:
        thread.join(timeout=5)
    assert bootstrapper._thread is None


def test_every_feature_names_a_support_asset():
    assert OPT_IN_ASSETS <= set(assets.SUPPORT_ASSET_KEYS)
    assert all(feature.download_bytes > 10**9 for feature in FEATURES.values())


def test_a_fresh_start_fetches_only_core_assets(nothing_cached: None, tmp_path: Path):
    b = boot.SupportAssetBootstrapper({}, EnabledFeatures(tmp_path / "features.json"))
    ran = _recording(b)
    b.start()
    _join(b)
    assert set(ran) == set(boot.LABELS) - OPT_IN_ASSETS


def test_an_enabled_feature_is_fetched_now_and_resumed_at_the_next_start(
    nothing_cached: None, tmp_path: Path
):
    enabled = EnabledFeatures(tmp_path / "sub" / "features.json")
    b = boot.SupportAssetBootstrapper({}, enabled)
    ran = _recording(b)
    b.enable(["captions"])
    _join(b)
    assert ran == ["vlm"]

    restarted = boot.SupportAssetBootstrapper({}, enabled)
    ran = _recording(restarted)
    restarted.start()
    _join(restarted)
    assert "vlm" in ran and "geometry" not in ran


def test_a_restart_reports_a_waiting_feature_as_downloading(
    nothing_cached: None, tmp_path: Path
):
    enabled = EnabledFeatures(tmp_path / "features.json")
    enabled.add(["voice"])
    b = boot.SupportAssetBootstrapper({}, enabled)
    b._enqueue = lambda keys: None  # type: ignore[method-assign]
    b.start()
    assert b._state["asr"]["status"] == "downloading"
    assert set(b._state) == {"asr"}


def test_a_damaged_file_means_nothing_is_enabled(tmp_path: Path):
    path = tmp_path / "features.json"
    path.write_text("not json")
    assert EnabledFeatures(path).load() == set()
    path.write_text('{"enabled": ["captions", "unknown"]}')
    assert EnabledFeatures(path).load() == {"captions"}


def test_progress_is_the_larger_byte_count_and_ignores_file_counts():
    state: dict = {"downloaded_bytes": 0}
    bar_class = boot.progress_bar_class(state)
    download = bar_class(total=100, initial=10, unit="B", unit_scale=True)
    download.update(30)
    transfer = bar_class(total=100, unit="B", name="huggingface_hub.xet_get.transfer")
    transfer.update(25)
    bar_class(total=3, unit="it").update(1)
    assert state["downloaded_bytes"] == 40
    transfer.update(50)  # received, but not written to the file yet
    assert state["downloaded_bytes"] == 75
    download.update(60)
    assert state["downloaded_bytes"] == 100


def test_weights_must_be_present_before_a_snapshot_counts(
    monkeypatch: pytest.MonkeyPatch,
):
    """An interrupted download leaves the small files, not the weights."""
    monkeypatch.setattr(
        assets,
        "cached_snapshot_path",
        lambda _repo, name, _rev=None: None if name.endswith(".safetensors") else Path(name),
    )
    assert not assets.vlm_cached()
    assert not assets.asr_cached()


def test_services_refuse_instead_of_downloading(nothing_cached: None):
    with pytest.raises(VlmUnavailableError, match="not enabled"):
        VlmService()._ensure_loaded()
    with pytest.raises(AsrUnavailableError, match="not enabled"):
        AsrService()._ensure_loaded()


def test_enable_endpoint(nothing_cached: None, tmp_path: Path):
    app = create_app(
        Settings(
            models_root=tmp_path / "models",
            catalog_live=False,
            bootstrap_assets=False,
            features_path=tmp_path / "features.json",
        )
    )
    # Queue without running, so the reported state is the waiting one.
    queued: list[str] = []
    app.state.bootstrapper._enqueue = lambda keys: queued.extend(keys)
    client = TestClient(app)

    before = client.get("/models").json()["features"]
    assert set(before) == set(FEATURES)
    assert {f["status"] for f in before.values()} == {"missing"}

    res = client.post("/features/enable", json={"features": ["voice", "turn3d"]})
    assert res.status_code == 202
    features = res.json()["features"]
    assert features["voice"]["status"] == features["turn3d"]["status"] == "downloading"
    assert features["captions"]["status"] == "missing"
    assert queued == ["asr", "geometry"]

    client.post("/features/enable", json={"features": ["voice"]})
    assert queued == ["asr", "geometry"]  # already waiting: not queued twice

    assert client.post("/features/enable", json={"features": ["x"]}).status_code == 422
