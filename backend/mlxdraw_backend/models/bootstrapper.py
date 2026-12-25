"""Support-asset downloads: at startup, and when a feature is enabled.

At backend startup a daemon thread resolves the support assets into the
shared HF cache (@doc docs/backend/model-management.md) through the same
sha-pinned `assets.py` path an in-flight job would use: the
core assets always, an opt-in feature's asset only when the user enabled the
feature. Enabling a feature while the server runs queues its asset on the
same thread. The server keeps listening while downloads run.

Already-cached assets skip silently (the offline presence check itself
verifies pins). Per-asset runtime state lives in a plain dict owned by the
app via `app.state`: this class mutates it, routes only read it.
"""

from __future__ import annotations

import logging
import threading
from collections import deque
from collections.abc import Callable, Iterable
from typing import Any

from huggingface_hub.utils import tqdm

from .assets import (
    ASR_REPO,
    ASR_REVISION,
    CONTROLNET_SPEC,
    DMD2_LORA_SPEC,
    LAMA_SPEC,
    MATTING_SPEC,
    NSFW_DETECTOR_SPEC,
    SAM_SPEC,
    TAESD_DECODER_SPEC,
    VLM_REPO,
    VLM_REVISION,
    ensure_asset,
    ensure_geometry_files,
    ensure_tokenizer_files,
    support_asset_presence,
)
from .features import FEATURES, OPT_IN_ASSETS, EnabledFeatures

logger = logging.getLogger("mlxdraw.bootstrap")

# Statuses owned by the bootstrapper thread; `ready` reporting on
# GET /models always re-derives from the offline presence check.
AssetState = dict[str, Any]

LABELS: dict[str, str] = {
    "dmd2_lora": "DMD2 LoRA",
    "taesd_decoder": "TAESD decoder",
    "nsfw_detector": "NSFW detector (SFW mode)",
    "clip_tokenizers": "CLIP tokenizer files",
    "segmentation": "SAM 2.1 cut-out checkpoint",
    "matting": "ViTMatte soft-matte model",
    "geometry": "MoGe-3 geometry model",
    "lama": "LaMa object-removal model",
    "controlnet": "Union ControlNet (Replace)",
    "vlm": "VLM (Qwen3.5)",
    "asr": "ASR (Qwen3-ASR)",
}


def initial_support_state() -> dict[str, AssetState]:
    """Per-asset runtime state before the bootstrapper thread runs.

    Offline presence check per key: cached assets start as `ready`, absent
    ones as `missing` (they flip to `downloading` when the thread reaches
    them, keeping "absent and not in flight" truthful while earlier assets
    download).
    """
    return {
        key: {"status": "ready" if present else "missing", "error": None}
        for key, present in support_asset_presence().items()
    }


def fetch_vlm(tqdm_class: type[tqdm] | None = None) -> None:
    """Qwen3.5 at the pinned revision (single whole-snapshot repo).

    allow_patterns keeps the snapshot to weights, config/tokenizer sidecars
    and the chat template — no unrelated repo files.
    """
    from huggingface_hub import snapshot_download

    snapshot_download(
        repo_id=VLM_REPO,
        revision=VLM_REVISION,
        allow_patterns=["*.safetensors", "*.json", "*.jinja"],
        tqdm_class=tqdm_class,  # type: ignore[arg-type]
    )


def fetch_asr(tqdm_class: type[tqdm] | None = None) -> None:
    """Qwen3-ASR at the pinned revision (single-file 8-bit snapshot)."""
    from huggingface_hub import snapshot_download

    snapshot_download(
        repo_id=ASR_REPO,
        revision=ASR_REVISION,
        tqdm_class=tqdm_class,  # type: ignore[arg-type]
    )


def progress_bar_class(state: AssetState) -> type[tqdm]:
    """A tqdm class that reports a download's bytes as `state["downloaded_bytes"]`.

    huggingface_hub counts bytes in bars with the unit "B", and may count the
    same bytes twice: once as network transfer, once as file content. The
    content of a large file is written long after it was received, so the
    larger count is reported; the content reaches exactly the file size.
    Nothing is printed.
    """
    counted = {"transfer": 0, "content": 0}

    class StateBar(tqdm):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            name = str(kwargs.get("name") or "")
            self._counter = "transfer" if name.endswith(".transfer") else "content"
            self._counts_bytes = kwargs.get("unit") == "B"
            kwargs["disable"] = True
            super().__init__(*args, **kwargs)
            self._add(kwargs.get("initial") or 0)

        def _add(self, count: float) -> None:
            if self._counts_bytes:
                counted[self._counter] += int(count)
                state["downloaded_bytes"] = max(counted.values())

        def update(self, n: float | None = 1) -> bool | None:
            self._add(n or 0)
            return super().update(n)

    return StateBar


class SupportAssetBootstrapper:
    """Sequential support-asset downloader on one daemon thread."""

    def __init__(
        self,
        state: dict[str, AssetState],
        enabled: EnabledFeatures | None = None,
    ) -> None:
        self._state = state
        self._enabled = enabled
        self._lock = threading.Lock()
        self._queue: deque[str] = deque()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        """Queue the core assets and those of the enabled features."""
        features = self._enabled.load() if self._enabled is not None else set()
        wanted = {FEATURES[key].asset for key in features}
        self._mark_waiting(wanted)
        self._enqueue(
            key for key in self._jobs() if key not in OPT_IN_ASSETS or key in wanted
        )

    def enable(self, features: Iterable[str]) -> None:
        """Remember the features as enabled and queue what they still need."""
        features = list(features)
        if self._enabled is not None:
            self._enabled.add(features)
        self._enqueue(self._mark_waiting(FEATURES[key].asset for key in features))

    def _mark_waiting(self, wanted: Iterable[str]) -> list[str]:
        """The assets still to fetch, reported as downloading until their turn."""
        presence = support_asset_presence()
        missing = [
            asset
            for asset in wanted
            if not presence[asset]
            and self._state.get(asset, {}).get("status") != "downloading"
        ]
        for asset in missing:
            self._state[asset] = {
                "status": "downloading",
                "error": None,
                "downloaded_bytes": 0,
            }
        return missing

    def _enqueue(self, keys: Iterable[str]) -> None:
        with self._lock:
            self._queue.extend(keys)
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, name="support-asset-bootstrap", daemon=True
                )
                self._thread.start()

    def _jobs(self) -> dict[str, Callable[[type[tqdm]], object]]:
        return {
            "dmd2_lora": lambda bar: ensure_asset(DMD2_LORA_SPEC, True, bar),
            "taesd_decoder": lambda bar: ensure_asset(TAESD_DECODER_SPEC, True, bar),
            "nsfw_detector": lambda bar: ensure_asset(NSFW_DETECTOR_SPEC, True, bar),
            "clip_tokenizers": lambda _bar: ensure_tokenizer_files(),
            "segmentation": lambda bar: ensure_asset(SAM_SPEC, True, bar),
            "matting": lambda bar: ensure_asset(MATTING_SPEC, True, bar),
            "lama": lambda bar: ensure_asset(LAMA_SPEC, True, bar),
            "controlnet": lambda bar: ensure_asset(CONTROLNET_SPEC, True, bar),
            "vlm": fetch_vlm,
            "asr": fetch_asr,
            "geometry": lambda bar: ensure_geometry_files(True, bar),
        }

    def _run(self) -> None:
        jobs = self._jobs()
        while True:
            with self._lock:
                if not self._queue:
                    self._thread = None
                    return
                key = self._queue.popleft()
            self._run_job(key, jobs[key])

    def _run_job(self, key: str, job: Callable[[type[tqdm]], object]) -> None:
        label = LABELS[key]
        if support_asset_presence()[key]:
            logger.debug("%s already cached (pin verified); skipping", label)
            self._state[key] = {"status": "ready", "error": None}
            return
        state: AssetState = {
            "status": "downloading",
            "error": None,
            "downloaded_bytes": 0,
        }
        self._state[key] = state
        logger.info("downloading %s…", label)
        try:
            job(progress_bar_class(state))
        except Exception as exc:  # noqa: BLE001 — every failure is user-facing state
            self._state[key] = {"status": "failed", "error": str(exc) or repr(exc)}
            logger.error("download failed: %s (%s)", label, exc)
        else:
            self._state[key] = {"status": "ready", "error": None}
            logger.info("download complete: %s", label)
