"""Checkpoint classification + API smoke tests (CPU-only, offline-safe)."""

from pathlib import Path
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.classifier import (
    Architecture,
    classify_architecture,
)


def _header(*prefixes: str) -> dict:
    return {f"{p}k{i}": {"dtype": "F16", "shape": [1]} for i, p in enumerate(prefixes)}


UNET = "model.diffusion_model."
CLIP_L = "conditioner.embedders.0.transformer."
BIG = "conditioner.embedders.1.model."
REFINER_BIG = "conditioner.embedders.0.model."


@pytest.mark.parametrize(
    ("prefixes", "expected"),
    [
        ((UNET, CLIP_L, BIG), "sdxl"),
        ((UNET, REFINER_BIG), "sdxl-refiner"),
        ((UNET, CLIP_L), "sd1.5"),
        ((CLIP_L, BIG), "unknown"),  # no UNet
        ((UNET, REFINER_BIG, CLIP_L), "sd1.5"),  # hybrid: CLIP-L + bigG-in-0
        ((), "unknown"),
    ],
)
def test_classify_architecture(prefixes: tuple[str, ...], expected: Architecture):
    assert classify_architecture(_header(*prefixes)) == expected


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    settings = Settings(
        models_root=tmp_path,
        checkpoint_lru_cap=2,
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_live=False,  # offline-safe: serve the bundled snapshot
        bootstrap_assets=False,  # no startup network downloads in tests
    )
    return TestClient(create_app(settings))


def test_health(client: TestClient):
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["active_job"] is None
    assert isinstance(body["device"], str)


def test_models_empty_root(client: TestClient):
    res = client.get("/models")
    assert res.status_code == 200
    body = res.json()
    # no models-root files (the temp root is empty); HF-cache-resident catalog
    # entries may legitimately appear on a machine that downloaded them
    assert all(m["source"] == "hf_cache" for m in body["models"])
    assert body["installed_catalog_ids"] == [
        m["id"] for m in body["models"] if m["source"] == "hf_cache"
    ]
    assert body["checkpoint_lru_cap"] == 2
    assert body["size_contract"]["alignment"] == 64
    assert body["size_contract"]["min_area_mp"] == 0.20
    assert body["size_contract"]["max_area_mp"] == 5.0


def test_models_catalog_snapshot_offline(client: TestClient):
    res = client.get("/models/catalog")
    assert res.status_code == 200
    body = res.json()
    assert body["source"] == "snapshot"
    ids = [e["id"] for e in body["entries"]]
    assert "sdxl-base-1.0" in ids
    for e in body["entries"]:
        assert e["repo_id"] and e["layout"] == "single_file"
        assert e["sha256"] and e["size_bytes"] and e["size_bytes"] > 0
        assert e["flagged"] == []


def test_models_catalog_unknown_entry_is_404(client: TestClient):
    res = client.get("/models/catalog/no-such-entry")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "model_not_found"

    res = client.post("/models/catalog/no-such-entry/install")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "model_not_found"


def test_models_not_installed_catalog_entry_refuses_jobs_input(client: TestClient):
    # resolution never downloads: a not-installed catalog id is a typed error
    from mlxdraw_backend.models.assets import AssetError

    manager = cast(Any, client.app).state.models
    with pytest.raises(AssetError, match="not installed"):
        manager.resolve_path("realvisxl-v4.0")


def test_cors_allows_vite_dev_origin(client: TestClient):
    res = client.get("/health", headers={"Origin": "http://localhost:5173"})
    assert res.status_code == 200
    assert res.headers["access-control-allow-origin"] == "http://localhost:5173"
