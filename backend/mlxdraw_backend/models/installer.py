"""Background installs of image models, one at a time.

An install downloads several gigabytes, so it runs on its own thread and the
request that starts it answers at once. `GET /models` reports the bytes
received so far; a reloaded page therefore finds a running install again
(@doc docs/backend/model-management.md#installation-post-modelscatalogidinstall).
"""

from __future__ import annotations

import logging
import threading
from typing import Any

from .bootstrapper import progress_bar_class
from .catalog import CatalogEntry
from .manager import ModelManager

logger = logging.getLogger("mlxdraw.install")


class InstallActiveError(RuntimeError):
    """Another image model is being installed."""


class ModelInstaller:
    """Runs one install at a time and remembers how the last one failed."""

    def __init__(self, manager: ModelManager) -> None:
        self._manager = manager
        self._lock = threading.Lock()
        self._entry: CatalogEntry | None = None
        self._state: dict[str, Any] = {}
        self._thread: threading.Thread | None = None

    def start(self, entry: CatalogEntry) -> bool:
        """Start installing `entry`; False when it is already installed.

        Starting the entry that is being installed changes nothing.
        """
        with self._lock:
            if self._entry is not None and self._state["status"] == "downloading":
                if self._entry.id == entry.id:
                    return True
                raise InstallActiveError(
                    f"{self._entry.title} is still being installed; "
                    "one model can be installed at a time"
                )
            if self._manager.installed_path(entry) is not None:
                self._entry = None
                return False
            self._entry = entry
            self._state = {"status": "downloading", "error": None, "downloaded_bytes": 0}
            self._thread = threading.Thread(
                target=self._run, args=(entry, self._state), name="model-install", daemon=True
            )
            self._thread.start()
            return True

    def current(self) -> dict[str, Any] | None:
        """The running or failed install, or None."""
        with self._lock:
            entry, state = self._entry, dict(self._state)
        if entry is None:
            return None
        size = self._manager.catalog.size_for(entry)
        loaded = state.get("downloaded_bytes", 0)
        return {
            "id": entry.id,
            "title": entry.title,
            "status": state["status"],
            "download_bytes": size,
            "downloaded_bytes": loaded if size is None else min(loaded, size),
            "error": state["error"],
        }

    def _run(self, entry: CatalogEntry, state: dict[str, Any]) -> None:
        logger.info("installing %s…", entry.title)
        try:
            self._manager.install_entry(entry.id, progress_bar_class(state))
        except Exception as exc:  # noqa: BLE001 — every failure is user-facing state
            logger.error("install failed: %s (%s)", entry.title, exc)
            with self._lock:
                state.update(status="failed", error=str(exc) or repr(exc))
        else:
            logger.info("install complete: %s", entry.title)
            with self._lock:
                self._entry = None
