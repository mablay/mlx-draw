"""Background installs: progress, failure, one at a time, the API (offline)."""

import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from mlxdraw_backend.api.app import create_app
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.manager import ModelManager

ENTRY = "sdxl-base-1.0"
INSTALL = f"/models/catalog/{ENTRY}/install"


class Download:
    """Stands in for the download: runs until the test lets it end."""

    def __init__(self) -> None:
        self.reached = threading.Event()
        self.release = threading.Event()
        self.error: Exception | None = None
        self.installed: set[str] = set()

    def install(self, model_id: str, bar_class: Any) -> tuple[Path, bool]:
        bar = bar_class(total=100, unit="B")
        bar.update(40)
        self.reached.set()
        assert self.release.wait(timeout=5)
        if self.error is not None:
            raise self.error
        self.installed.add(model_id)
        return Path("model"), False


@pytest.fixture()
def download(monkeypatch: pytest.MonkeyPatch) -> Download:
    fake = Download()
    monkeypatch.setattr(
        ModelManager, "install_entry", lambda _self, mid, bar=None: fake.install(mid, bar)
    )
    monkeypatch.setattr(
        ModelManager,
        "installed_path",
        lambda _self, entry: Path(__file__) if entry.id in fake.installed else None,
    )
    return fake


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    settings = Settings(
        models_root=tmp_path / "models",
        catalog_cache_path=tmp_path / "catalog.json",
        catalog_live=False,
        bootstrap_assets=False,
        features_path=tmp_path / "features.json",
    )
    return TestClient(create_app(settings))


def _finish(client: TestClient, download: Download) -> dict[str, Any]:
    app: Any = client.app
    download.release.set()
    app.state.installer._thread.join(timeout=5)
    return client.get("/models").json()


def test_an_install_answers_at_once_and_reports_progress(
    client: TestClient, download: Download
):
    assert client.get("/models").json()["install"] is None
    res = client.post(INSTALL)
    assert (res.status_code, res.json()) == (202, {"id": ENTRY, "installed": False})
    assert download.reached.wait(timeout=5)

    install = client.get("/models").json()["install"]
    assert install["id"] == ENTRY and install["title"] == "SDXL Base 1.0"
    assert install["status"] == "downloading"
    assert install["downloaded_bytes"] == 40
    assert install["download_bytes"] == 6938078334

    body = _finish(client, download)
    assert body["install"] is None
    assert body["installed_catalog_ids"] == [ENTRY]


def test_a_model_is_not_listed_before_its_install_is_checked(
    client: TestClient, download: Download
):
    client.post(INSTALL)
    assert download.reached.wait(timeout=5)
    download.installed.add(ENTRY)  # the file is in place, its hash not checked yet
    body = client.get("/models").json()
    assert body["models"] == [] and body["installed_catalog_ids"] == []
    assert _finish(client, download)["installed_catalog_ids"] == [ENTRY]


def test_a_second_model_has_to_wait(client: TestClient, download: Download):
    client.post(INSTALL)
    assert client.post(INSTALL).status_code == 202  # the same one: nothing changes
    other = client.post("/models/catalog/realvisxl-v5.0/install")
    assert other.status_code == 409
    assert other.json()["error"]["code"] == "install_active"
    _finish(client, download)


@pytest.mark.parametrize(
    ("raised", "shown"), [(OSError("disk full"), "disk full"), (OSError(), "OSError()")]
)
def test_a_failure_is_reported_and_can_be_retried(
    client: TestClient, download: Download, raised: Exception, shown: str
):
    download.error = raised
    client.post(INSTALL)
    install = _finish(client, download)["install"]
    assert (install["status"], install["error"]) == ("failed", shown)

    download.error = None
    assert client.post(INSTALL).status_code == 202
    assert _finish(client, download)["install"] is None


def test_an_installed_model_is_not_downloaded_again(
    client: TestClient, download: Download
):
    download.installed.add(ENTRY)
    assert client.post(INSTALL).json() == {"id": ENTRY, "installed": True}
    assert not download.reached.is_set()
