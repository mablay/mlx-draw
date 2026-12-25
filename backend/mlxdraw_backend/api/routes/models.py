"""Model surface routes (@doc docs/backend/model-management.md).

Six endpoints, one per access pattern, because they differ in cost,
network behavior, and lifecycle:

- `GET /models` — local state only: fast, offline-safe, never a network
  request. Locally present checkpoints (models root + HF cache),
  architecture classification, per-asset support-asset status (DMD2 LoRA,
  TAESD, Qwen3.5 VLM, CLIP tokenizers — ready/downloading/failed/missing
  from the startup bootstrapper), disk usage, size-contract parameters,
  and which catalog entries are already installed.
- `GET /models/catalog` — the candidate list: bundled snapshot plus
  live-discovered candidates, cached in memory and on disk (TTL), the last
  refresh served offline, the bundled snapshot as permanent fallback.
  Optional `search` (Hub substring match on repo ids) and `cursor` (next
  page from a previous response) bypass the cache and answer from one live
  Hub call; both responses carry `next_cursor` for pagination.
- `GET /models/catalog/{id}` — per-candidate verification: one small
  ranged header GET (no weight bytes) confirms architecture, detects
  embedded LoRA/embedding weights, and captures the download pin.
- `POST /models/catalog/{id}/install` — explicit installation, the only
  path that fetches weight bytes: sha-pinned, idempotent. Answers at once;
  `GET /models` reports the progress.
- `POST /features/enable` — enables opt-in features: queues their model
  downloads in the background and answers at once with every feature's
  state. Enabling a failed feature again retries it.
- `DELETE /models/{id}` — removes an installed HF-cache catalog
  checkpoint, blobs included, freeing real disk. models-root files are
  user-managed and never deletable here.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request

from ...models import assets
from ...models.features import FEATURES
from ...size_contract import ALIGNMENT, MAX_AREA_MP, MIN_AREA_MP
from ..errors import BackendError
from ..schemas import (
    CatalogEntryOut,
    CatalogResponse,
    DeleteModelResponse,
    DiskUsage,
    EnableFeaturesRequest,
    FeaturesResponse,
    FeatureState,
    InstallResponse,
    ModelInfo,
    ModelInstallState,
    ModelsResponse,
    SizeContract,
    SupportAssetState,
    SupportAssetStatus,
    VerificationResponse,
)

router = APIRouter(tags=["models"])


@router.get("/models", response_model=ModelsResponse)
def list_models(request: Request) -> ModelsResponse:
    manager = request.app.state.models
    settings = request.app.state.settings
    install = request.app.state.installer.current()
    infos, installed = manager.list_local()
    if install is not None:
        # Files may be in place before the install has checked them.
        infos = [info for info in infos if info.id != install["id"]]
        installed = [entry_id for entry_id in installed if entry_id != install["id"]]
    states = _support_states(request.app.state.support_assets)
    checkpoints_bytes = sum(info.size_bytes for info in infos)
    support_bytes = sum(
        state.size_bytes for state in states.values() if state.size_bytes is not None
    )
    return ModelsResponse(
        models=[ModelInfo(**info.__dict__) for info in infos],
        installed_catalog_ids=installed,
        install=None if install is None else ModelInstallState(**install),
        support_assets=SupportAssetStatus(**states),
        features=_feature_states(request.app.state.support_assets, states),
        disk_usage=DiskUsage(
            checkpoints_bytes=checkpoints_bytes,
            support_bytes=support_bytes,
            total_bytes=checkpoints_bytes + support_bytes,
        ),
        models_root=str(settings.models_root),
        checkpoint_lru_cap=settings.checkpoint_lru_cap,
        size_contract=SizeContract(
            alignment=ALIGNMENT, min_area_mp=MIN_AREA_MP, max_area_mp=MAX_AREA_MP
        ),
    )


@router.post(
    "/features/enable", response_model=FeaturesResponse, status_code=202
)
def enable_features(body: EnableFeaturesRequest, request: Request) -> FeaturesResponse:
    request.app.state.bootstrapper.enable(body.features)
    runtime = request.app.state.support_assets
    return FeaturesResponse(features=_feature_states(runtime, _support_states(runtime)))


@router.delete("/models/{model_id}", response_model=DeleteModelResponse)
def delete_model(model_id: str, request: Request) -> DeleteModelResponse:
    manager = request.app.state.models
    entry = manager.catalog.get_entry(model_id)
    if entry is None:
        root = request.app.state.settings.models_root
        if root.is_dir() and (
            (root / f"{model_id}.safetensors").is_file() or (root / model_id).is_file()
        ):
            raise BackendError(
                "model_readonly",
                f"{model_id!r} is a user-managed models-root file; delete it "
                "from disk yourself",
            )
        raise BackendError("model_not_found", f"unknown model id {model_id!r}")
    freed = manager.delete_installed_entry(entry)
    return DeleteModelResponse(id=model_id, freed_bytes=freed)


def _feature_states(
    runtime: dict[str, dict[str, Any]], states: dict[str, SupportAssetState]
) -> dict[str, FeatureState]:
    """Every opt-in feature, seen through the asset it needs."""
    features: dict[str, FeatureState] = {}
    for key, feature in FEATURES.items():
        state = states[feature.asset]
        loaded = (runtime.get(feature.asset) or {}).get("downloaded_bytes", 0)
        features[key] = FeatureState(
            asset=feature.asset,
            status=state.status,
            download_bytes=feature.download_bytes,
            downloaded_bytes=min(loaded, feature.download_bytes)
            if state.status == "downloading"
            else 0,
            error=state.error,
        )
    return features


def _support_states(
    runtime: dict[str, dict[str, Any]],
) -> dict[str, SupportAssetState]:
    """Per-asset status: offline presence check first, bootstrapper override.

    `ready` always re-derives from the offline presence check (bootstrapper
    completion is only reported after the same check passed inside
    `ensure_asset`); `downloading`/`failed` come from the bootstrapper
    thread's state holder on `app.state`.
    """
    presence = assets.support_asset_presence()
    sizes = assets.support_asset_sizes()
    states: dict[str, SupportAssetState] = {}
    for key in assets.SUPPORT_ASSET_KEYS:
        runtime_state = (runtime or {}).get(key) or {}
        if presence[key]:
            status, error = "ready", None
        else:
            status = runtime_state.get("status", "missing")
            error = runtime_state.get("error")
            if status not in ("downloading", "failed"):
                status, error = "missing", None
        states[key] = SupportAssetState(
            status=status, size_bytes=sizes[key], error=error
        )
    return states


@router.get("/models/catalog", response_model=CatalogResponse)
def model_catalog(
    request: Request,
    search: str | None = None,
    cursor: str | None = None,
) -> CatalogResponse:
    manager = request.app.state.models
    if search or cursor:
        entries, source, next_cursor = manager.catalog.search_entries(
            search or "", cursor
        )
    else:
        entries, source, next_cursor = manager.catalog.entries()
    return CatalogResponse(
        entries=[_entry_out(manager, e) for e in entries],
        source=source,
        next_cursor=next_cursor,
    )


@router.get("/models/catalog/{entry_id}", response_model=VerificationResponse)
def verify_catalog_entry(entry_id: str, request: Request) -> VerificationResponse:
    manager = request.app.state.models
    entry = _entry_or_404(manager, entry_id)
    result = manager.verify_catalog_entry(entry_id)
    return VerificationResponse(
        id=entry.id,
        repo_id=entry.repo_id,
        layout=entry.layout,
        architecture=result.architecture,
        embedded_lora_keys=result.embedded_lora_keys,
        embedded_embedding_keys=result.embedded_embedding_keys,
        content_hash=result.content_hash or manager.catalog.pin_for(entry),
        size_bytes=result.size_bytes or entry.size_bytes,
        flagged=list(entry.flagged),
    )


@router.post(
    "/models/catalog/{entry_id}/install", response_model=InstallResponse, status_code=202
)
def install_catalog_entry(entry_id: str, request: Request) -> InstallResponse:
    manager = request.app.state.models
    entry = _entry_or_404(manager, entry_id)
    started = request.app.state.installer.start(entry)
    return InstallResponse(id=entry.id, installed=not started)


def _entry_or_404(manager, entry_id: str):
    entry = manager.catalog.get_entry(entry_id)
    if entry is None:
        raise BackendError("model_not_found", f"unknown catalog entry {entry_id!r}")
    return entry


def _entry_out(manager, entry):
    return CatalogEntryOut(
        id=entry.id,
        title=entry.title,
        repo_id=entry.repo_id,
        filename=entry.filename,
        layout=entry.layout,
        size_bytes=manager.catalog.size_for(entry),
        sha256=manager.catalog.pin_for(entry),
        downloads=entry.downloads,
        flagged=list(entry.flagged),
        bundled=entry.bundled,
        notes=entry.notes,
    )
