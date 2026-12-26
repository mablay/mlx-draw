"""Which frontends may read the backend's answers."""

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings


@pytest.mark.parametrize(
    ("origin", "allowed"),
    [
        ("http://localhost:5173", True),
        ("http://localhost:5174", True),
        ("http://127.0.0.1:5175", True),
        ("http://192.168.1.20:5174", True),
        ("http://localhost:3000", False),
        ("https://example.com", False),
    ],
)
def test_several_frontends_can_use_one_backend(tmp_path: Path, origin: str, allowed: bool):
    settings = Settings(
        models_root=tmp_path,
        catalog_cache_path=tmp_path / "catalog.json",
        features_path=tmp_path / "features.json",
        catalog_live=False,
        bootstrap_assets=False,
    )
    response = TestClient(create_app(settings)).get("/health", headers={"Origin": origin})
    assert response.headers.get("access-control-allow-origin") == (origin if allowed else None)
