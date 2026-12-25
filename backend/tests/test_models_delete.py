"""Models API: per-asset support status, disk usage, and DELETE (offline).

Fake HF-cache layouts: snapshot files are symlinks into `blobs/` exactly
like a real hub cache, so blob-deletion mechanics are exercised without
any network. `try_to_load_from_cache` is stubbed to read those layouts.
"""

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.bootstrapper import (
    SupportAssetBootstrapper,
    initial_support_state,
)

COMMIT = "abc123def456"


def _hub_dir(tmp_path: Path) -> Path:
    return tmp_path / "hub"


def _repo_dir(hub: Path, repo_id: str) -> Path:
    return hub / f"models--{repo_id.replace('/', '--')}"


def _fake_cache(monkeypatch: pytest.MonkeyPatch, hub: Path) -> None:
    """Stub the offline cache lookup to read the fake hub layout.

    `sha256_file` is stubbed to the declared pins so presence checks verify
    (the real pins are preimages of real content; faking the hasher keeps
    the test offline without weakening what it exercises).
    """
    from mlxdraw_backend.models import assets

    def lookup(repo_id: str, filename: str, revision: str | None = None) -> Any:
        path = _repo_dir(hub, repo_id) / "snapshots" / COMMIT / filename
        return str(path) if path.is_file() or path.is_symlink() else None

    def fake_sha(path: Any) -> str:
        name = Path(str(path)).name
        if name.endswith(".safetensors"):
            for spec in (assets.DMD2_LORA_SPEC, assets.TAESD_DECODER_SPEC):
                if name == spec.filename and spec.sha256 is not None:
                    return spec.sha256
        return "0" * 64

    monkeypatch.setattr(assets, "try_to_load_from_cache", lookup)
    monkeypatch.setattr(assets, "sha256_file", fake_sha)


def _install_fake_file(
    hub: Path, repo_id: str, filename: str, size: int
) -> tuple[Path, Path]:
    """Blob + snapshot symlink, mirroring the real HF cache layout."""
    blob = _repo_dir(hub, repo_id) / "blobs" / f"etag-{filename.replace('/', '-')}"
    blob.parent.mkdir(parents=True, exist_ok=True)
    blob.write_bytes(b"x" * size)
    snapshot = _repo_dir(hub, repo_id) / "snapshots" / COMMIT / filename
    snapshot.parent.mkdir(parents=True, exist_ok=True)
    snapshot.symlink_to(blob)
    return snapshot, blob


@pytest.fixture()
def hub(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    _dir = _hub_dir(tmp_path)
    _fake_cache(monkeypatch, _dir)
    return _dir


@pytest.fixture()
def client(tmp_path: Path, hub: Path) -> TestClient:
    settings = Settings(
        models_root=tmp_path / "models",
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    return TestClient(create_app(settings))


# --- GET /models -------------------------------------------------------------


def test_support_assets_are_per_asset_objects(client: TestClient):
    body = client.get("/models").json()
    for key in ("dmd2_lora", "taesd_decoder", "vlm", "clip_tokenizers"):
        state = body["support_assets"][key]
        assert state["status"] in ("ready", "downloading", "failed", "missing")
        assert state["size_bytes"] is None
        assert state["error"] is None
    # nothing cached in the fake hub yet -> all missing
    assert body["support_assets"]["dmd2_lora"]["status"] == "missing"
    assert body["support_assets"]["vlm"]["status"] == "missing"


def test_support_assets_report_ready_with_size(hub: Path, client: TestClient):
    _install_fake_file(
        hub, "tianweiy/DMD2", "dmd2_sdxl_4step_lora_fp16.safetensors", 1024
    )
    body = client.get("/models").json()
    state = body["support_assets"]["dmd2_lora"]
    assert state["status"] == "ready"
    assert state["size_bytes"] == 1024
    assert body["disk_usage"]["support_bytes"] >= 1024


def test_disk_usage_totals(client: TestClient):
    body = client.get("/models").json()
    usage = body["disk_usage"]
    assert usage["total_bytes"] == usage["checkpoints_bytes"] + usage["support_bytes"]
    assert usage["checkpoints_bytes"] == 0


def test_bootstrapper_state_overrides_missing(hub: Path, client: TestClient):
    state: dict[str, dict[str, Any]] = cast_support_state(client)
    state["vlm"] = {"status": "downloading", "error": None}
    state["dmd2_lora"] = {"status": "failed", "error": "boom"}
    body = client.get("/models").json()
    assert body["support_assets"]["vlm"]["status"] == "downloading"
    assert body["support_assets"]["dmd2_lora"]["status"] == "failed"
    assert body["support_assets"]["dmd2_lora"]["error"] == "boom"


def test_runtime_ready_without_cache_reports_missing(hub: Path, client: TestClient):
    # `ready` always re-derives from the offline presence check
    state = cast_support_state(client)
    state["vlm"] = {"status": "ready", "error": None}
    assert client.get("/models").json()["support_assets"]["vlm"]["status"] == "missing"


def cast_support_state(client: TestClient) -> dict[str, dict[str, Any]]:
    return client.app.state.support_assets  # type: ignore[no-any-return]


# --- DELETE /models/{id} ------------------------------------------------------


def test_delete_installed_single_file_frees_blob(hub: Path, client: TestClient):
    snapshot, blob = _install_fake_file(
        hub,
        "stabilityai/stable-diffusion-xl-base-1.0",
        "sd_xl_base_1.0.safetensors",
        4096,
    )
    res = client.delete("/models/sdxl-base-1.0")
    assert res.status_code == 200
    body = res.json()
    assert body == {"id": "sdxl-base-1.0", "freed_bytes": 4096}
    # blob really gone, not just the snapshot link
    assert not snapshot.is_symlink() and not snapshot.exists()
    assert not blob.exists()
    repo = _repo_dir(hub, "stabilityai/stable-diffusion-xl-base-1.0")
    assert not repo.exists()  # emptied repo dir pruned
    # GET /models no longer reports it as installed
    models = client.get("/models").json()
    assert "sdxl-base-1.0" not in models["installed_catalog_ids"]


def test_delete_keeps_shared_repo_files(hub: Path, client: TestClient):
    # two bundled entries share one repo: deleting one keeps the other's file
    _snapshot_a, _ = _install_fake_file(
        hub, "SG161222/RealVisXL_V4.0", "RealVisXL_V4.0.safetensors", 2048
    )
    other, other_blob = _install_fake_file(
        hub, "SG161222/RealVisXL_V4.0", "other.safetensors", 256
    )
    res = client.delete("/models/realvisxl-v4.0")
    assert res.status_code == 200
    assert res.json()["freed_bytes"] == 2048
    assert other.is_symlink() and other_blob.exists()  # untouched


def test_delete_unknown_id_is_404(client: TestClient):
    res = client.delete("/models/no-such-model")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "model_not_found"


def test_delete_models_root_file_is_readonly(tmp_path: Path, client: TestClient):
    root = client.app.state.settings.models_root  # type: ignore[union-attr]
    root.mkdir(parents=True)
    (root / "my-checkpoint.safetensors").write_bytes(b"user-managed")
    res = client.delete("/models/my-checkpoint")
    assert res.status_code == 409
    assert res.json()["error"]["code"] == "model_readonly"
    assert (root / "my-checkpoint.safetensors").exists()


def test_delete_not_installed_catalog_entry_is_404(client: TestClient):
    res = client.delete("/models/realvisxl-v4.0")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "model_not_found"


def test_delete_folder_layout_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hub: Path, client: TestClient
):
    from mlxdraw_backend.models.catalog import LAYOUT_FOLDER, CatalogEntry
    from mlxdraw_backend.models.manager import ModelManager

    # folder snapshot: several symlinked files inside one snapshot dir
    files = {
        "unet/diffusion_pytorch_model.safetensors": 3000,
        "unet/diffusion_pytorch_model.safetensors.index.json": 100,
        "model_index.json": 10,
    }
    for filename, size in files.items():
        _install_fake_file(
            hub, "acme/folder-model", filename, size
        )
    entry = CatalogEntry(
        id="acme-folder", title="Folder", repo_id="acme/folder-model",
        filename=None, layout=LAYOUT_FOLDER,
    )
    manager: ModelManager = client.app.state.models  # type: ignore[union-attr]
    monkeypatch.setattr(
        manager, "installed_path", lambda e: _repo_dir(hub, e.repo_id) / "snapshots" / COMMIT
    )
    freed = manager.delete_installed_entry(entry)
    assert freed == 3110
    snapshot_dir = _repo_dir(hub, "acme/folder-model") / "snapshots" / COMMIT
    assert not snapshot_dir.exists()
    assert not (_repo_dir(hub, "acme/folder-model") / "blobs").exists()


# --- bootstrapper -------------------------------------------------------------


def _wait_idle(bootstrapper: SupportAssetBootstrapper) -> None:
    thread = bootstrapper._thread
    if thread is not None:
        thread.join(timeout=5)
    assert bootstrapper._thread is None


def test_initial_support_state_matches_presence(monkeypatch: pytest.MonkeyPatch):
    import mlxdraw_backend.models.bootstrapper as boot

    monkeypatch.setattr(
        boot, "support_asset_presence", lambda: {"dmd2_lora": True,
        "taesd_decoder": False, "clip_tokenizers": False, "vlm": False}
    )
    state = initial_support_state()
    assert state["dmd2_lora"]["status"] == "ready"
    assert state["taesd_decoder"]["status"] == "missing"


def test_bootstrapper_runs_jobs_and_records_failures(
    monkeypatch: pytest.MonkeyPatch,
):
    import mlxdraw_backend.models.bootstrapper as boot

    monkeypatch.setattr(
        boot,
        "support_asset_presence",
        lambda: {k: False for k in boot.LABELS},
    )
    calls: list[str] = []

    def ok(_bar: object) -> None:
        calls.append("ok")

    def boom(_bar: object) -> None:
        raise RuntimeError("network down")

    state = initial_support_state()
    b = SupportAssetBootstrapper(state)
    b._jobs = lambda: {  # type: ignore[method-assign]
        "dmd2_lora": ok,
        "vlm": boom,
        "taesd_decoder": lambda _bar: calls.append("after-failure"),
    }
    b._enqueue(["dmd2_lora", "vlm", "taesd_decoder"])
    _wait_idle(b)
    # one failed asset does not stop the sequential bootstrap
    assert calls == ["ok", "after-failure"]
    assert state["dmd2_lora"]["status"] == "ready"
    assert state["vlm"]["status"] == "failed"
    assert "network down" in (state["vlm"]["error"] or "")
    assert state["taesd_decoder"]["status"] == "ready"


def test_bootstrapper_skips_cached_assets(monkeypatch: pytest.MonkeyPatch):
    import mlxdraw_backend.models.bootstrapper as boot

    presence = {k: True for k in boot.LABELS}
    monkeypatch.setattr(boot, "support_asset_presence", lambda: presence)
    ran: list[str] = []
    state = initial_support_state()
    b = SupportAssetBootstrapper(state)
    b._jobs = lambda: {k: (lambda _bar, k=k: ran.append(k)) for k in boot.LABELS}  # type: ignore[method-assign]
    b.start()
    _wait_idle(b)
    assert ran == []  # everything cached: jobs never run
    assert all(s["status"] == "ready" for s in state.values())
