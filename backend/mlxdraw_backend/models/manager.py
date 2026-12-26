"""ModelManager: catalog resolution, explicit install, LRU residency.

- Checkpoints load in flight from the original safetensors on first use;
  weights stay heap-resident (MLX unified memory) and the least-recently-
  used checkpoint is evicted beyond the LRU cap; the memory keeper releases
  unused ones earlier when needed (core/residency.py)
  (@doc docs/backend/model-management.md). Two source layouts are supported:
  single-file ldm checkpoints and folder-layout (diffusers-style) repos.
- Discovery (`list_local`) never touches the network: models-root files are
  classified from their safetensors headers and installed catalog entries
  are detected via `try_to_load_from_cache`, annotated onto the catalog for
  the UI (`installed` flag without a second round-trip).
- Resolution never downloads: a not-installed checkpoint id raises a typed
  error. Installation is the explicit `install_entry` path — the only path
  that fetches weight bytes — sha-pinned against the verification-time
  content hash and idempotent.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path

from huggingface_hub.utils import tqdm

from ..core.residency import (
    ACTIVE_IDLE_SECONDS,
    HELPER_IDLE_SECONDS,
    Holding,
    MemoryKeeper,
    UseGroup,
)
from ..core.settings import Settings
from ..pipeline.bundle import SdxlBundle
from .assets import DMD2_LORA_SPEC, AssetError, ensure_asset, resolve_local
from .catalog import LAYOUT_FOLDER, CatalogEntry
from .catalog_service import CatalogService
from .classifier import (
    Architecture,
    classify_architecture,
    classify_diffusers_unet,
    read_safetensors_header,
)
from .loader import UNET_COMPONENT, load_sdxl_from_directory, load_sdxl_from_file
from .verify import UNET_FILE, UNET_INDEX_FILE


@dataclass
class CheckpointInfo:
    """Discovery record for one locally present checkpoint."""

    id: str  # stable id: catalog id, else filename stem
    filename: str
    path: str
    source: str  # "models_root" | "hf_cache"
    size_bytes: int
    architecture: Architecture
    sha256: str | None = None


class UnsupportedArchitectureError(ValueError):
    """Checkpoint architecture the backend does not serve (SDXL-only)."""


class UnknownCatalogEntryError(KeyError):
    """Model id matches no catalog entry or local checkpoint file."""


class ModelManager:
    """Owns checkpoint discovery, resolution, installation, and residency."""

    def __init__(
        self,
        settings: Settings,
        catalog: CatalogService | None = None,
        keeper: MemoryKeeper | None = None,
        group: UseGroup | None = None,
    ):
        self.settings = settings
        self.catalog = catalog or CatalogService(settings)
        self._bundles: OrderedDict[str, SdxlBundle] = OrderedDict()
        self._keeper = keeper or MemoryKeeper()
        # What a generation job uses: checkpoints, and the job manager's models.
        self.group = group or UseGroup()
        self._holdings: dict[str, Holding] = {}
        self._info_cache: dict[str, CheckpointInfo] = {}

    # --- discovery -------------------------------------------------------

    def list_local(self) -> tuple[list[CheckpointInfo], list[str]]:
        """(local checkpoints, installed catalog ids) — fast and offline.

        Scans the models root for single-file safetensors checkpoints and
        checks the HF cache for catalog entries; no network request ever.
        """
        infos: list[CheckpointInfo] = []
        installed: list[str] = []

        root = self.settings.models_root
        if root.is_dir():
            for path in sorted(root.glob("*.safetensors")):
                if path.name.startswith("."):
                    continue
                try:
                    arch = classify_architecture(read_safetensors_header(path))
                except (OSError, ValueError):
                    arch = "unknown"
                infos.append(
                    CheckpointInfo(
                        id=path.stem,
                        filename=path.name,
                        path=str(path),
                        source="models_root",
                        size_bytes=path.stat().st_size,
                        architecture=arch,
                    )
                )

        for entry in self.catalog._all_entries():
            cached = self.installed_path(entry)
            if cached is None:
                continue
            installed.append(entry.id)
            infos.append(
                CheckpointInfo(
                    id=entry.id,
                    filename=entry.filename or entry.id,
                    path=str(cached),
                    source="hf_cache",
                    size_bytes=self._entry_size(entry, cached),
                    architecture="sdxl",
                    sha256=self.catalog.pin_for(entry),
                )
            )
        return infos, installed

    def _entry_size(self, entry: CatalogEntry, path: Path) -> int:
        if path.is_dir():
            return sum(p.stat().st_size for p in path.rglob("*.safetensors"))
        return path.stat().st_size if entry.size_bytes is None else entry.size_bytes

    def installed_path(self, entry: CatalogEntry) -> Path | None:
        """Existing local copy of a catalog entry (offline check only)."""
        from .assets import cached_snapshot_path

        if entry.layout == LAYOUT_FOLDER:
            for marker in (
                UNET_FILE,
                "unet/diffusion_pytorch_model.fp16.safetensors",
                UNET_INDEX_FILE,
            ):
                hit = cached_snapshot_path(entry.repo_id, marker)
                if hit is not None:
                    return hit.parent.parent  # the snapshot directory
            return None
        return cached_snapshot_path(entry.repo_id, entry.filename or "")

    # --- resolution (never downloads) --------------------------------------

    def resolve_path(self, model_id: str) -> tuple[Path, str | None]:
        """Checkpoint file or snapshot dir for an id — offline only.

        Job submission never downloads: a not-installed catalog id raises a
        typed error; installation is the explicit install path.
        """
        root = self.settings.models_root
        local = root / f"{model_id}.safetensors"
        if root.is_dir() and local.is_file():
            return local, None
        entry = self.catalog.get_entry(model_id)
        if entry is not None:
            cached = self.installed_path(entry)
            if cached is not None:
                return cached, self.catalog.pin_for(entry)
            from .assets import AssetError

            raise AssetError(
                f"checkpoint {model_id!r} is not installed; use the catalog install endpoint"
            )
        # models-root filename without a known extension match is fine too
        if (
            root.is_dir()
            and (root / model_id).is_file()
            and model_id.endswith(".safetensors")
        ):
            return root / model_id, None
        from .assets import AssetError

        raise AssetError(f"unknown model id {model_id!r}")

    # --- verification -------------------------------------------------------

    def verify_catalog_entry(self, model_id: str):
        """Per-entry verification (idempotent, small ranged GET only)."""
        from .verify import verify_entry

        entry = self._require_entry(model_id)
        result = verify_entry(entry)
        self.catalog.record_verification(result)
        return result

    # --- installation (the only weight-byte path) ---------------------------

    def install_entry(
        self, model_id: str, tqdm_class: type[tqdm] | None = None
    ) -> tuple[Path, bool]:
        """Install a catalog entry; (path, already_present).

        Unverified entries are verified first, so a non-SDXL header is
        refused before any weight bytes are fetched. The download is
        sha-pinned against the verification-time content hash;
        re-installing an installed entry is a no-op. `tqdm_class` receives
        the download's byte progress.
        """
        entry = self._require_entry(model_id)
        cached = self.installed_path(entry)
        if cached is not None:
            return cached, True

        result = self._verify(entry)
        if entry.layout == LAYOUT_FOLDER:
            return self._install_folder(entry, result, tqdm_class), False
        return self._install_single_file(entry, result, tqdm_class), False

    def _require_entry(self, model_id: str) -> CatalogEntry:
        entry = self.catalog.get_entry(model_id)
        if entry is None:
            raise UnknownCatalogEntryError(model_id)
        return entry

    def _verify(self, entry: CatalogEntry):
        from .verify import verify_entry

        result = self.catalog.verification(entry.id)
        if result is None or (entry.layout != LAYOUT_FOLDER and not result.content_hash):
            result = verify_entry(entry)
            self.catalog.record_verification(result)
        return result

    def _install_single_file(
        self, entry: CatalogEntry, result, tqdm_class: type[tqdm] | None
    ) -> Path:
        import hashlib
        import os

        from huggingface_hub import hf_hub_download

        from .assets import AssetError

        if entry.filename is None:
            raise AssetError(f"catalog entry {entry.id} has no single-file filename")
        path = Path(
            hf_hub_download(
                repo_id=entry.repo_id, filename=entry.filename, tqdm_class=tqdm_class
            )
        )
        pin = self.catalog.pin_for(entry) or result.content_hash
        if pin:
            digest = hashlib.sha256()
            with open(path, "rb") as f:
                while chunk := f.read(1 << 20):
                    digest.update(chunk)
            if digest.hexdigest() != pin:
                os.remove(path)
                raise AssetError(
                    f"catalog download sha256 mismatch for "
                    f"{entry.repo_id}/{entry.filename} (expected {pin}); file removed"
                )
        return path

    def _install_folder(
        self, entry: CatalogEntry, result, tqdm_class: type[tqdm] | None
    ) -> Path:
        import hashlib

        from huggingface_hub import snapshot_download

        from .assets import AssetError

        snapshot = snapshot_download(
            repo_id=entry.repo_id,
            allow_patterns=result.files
            + _FOLDER_INSTALL_PATTERNS,  # tokenizers/scheduler/index beside the verified weights
            tqdm_class=tqdm_class,  # type: ignore[arg-type]
        )
        for component, pin in result.pins.items():
            path = Path(snapshot) / component
            if not path.is_file():
                raise AssetError(
                    f"installed snapshot is missing verified component {component}"
                )
            digest = hashlib.sha256()
            with open(path, "rb") as f:
                while chunk := f.read(1 << 20):
                    digest.update(chunk)
            if digest.hexdigest() != pin:
                raise AssetError(
                    f"catalog download sha256 mismatch for {entry.repo_id}/{component} "
                    f"(expected {pin})"
                )
        return Path(snapshot)

    # --- deletion ------------------------------------------------------------

    def delete_installed_entry(self, entry: CatalogEntry) -> int:
        """Delete an installed HF-cache catalog checkpoint, blobs included.

        HF snapshots symlink into `blobs/`: removing only the snapshot
        links frees no disk, so every resolved blob target (deduplicated —
        two catalog entries can share one repo) is removed too. Returns the
        freed bytes. Empty snapshot dirs are pruned; a wholly emptied repo
        directory is pruned as well.
        """
        import os

        cached = self.installed_path(entry)
        if cached is None:
            raise AssetError(f"checkpoint {entry.id!r} is not installed")

        links: list[Path] = []  # snapshot entries to unlink
        blobs: dict[Path, int] = {}  # real blob file -> size (deduplicated)

        def record(path: Path) -> None:
            links.append(path)
            target = path.resolve() if path.is_symlink() else path
            if target.is_file() and target.parent.name == "blobs":
                blobs.setdefault(target, target.stat().st_size)

        if cached.is_file():
            # Single-file entry: only this repo file — two catalog entries
            # can share one repo/snapshot dir.
            record(cached)
            snapshot_dir = cached.parent
        else:
            # Folder layout: the whole snapshot dir is the entry.
            snapshot_dir = cached
            for path in sorted(snapshot_dir.rglob("*")):
                if path.is_file() or path.is_symlink():
                    record(path)

        freed = sum(blobs.values())
        for path in links:
            os.unlink(path)
        for blob in blobs:
            os.unlink(blob)
        # drop dirs emptied by the unlinks (e.g. `unet/`), bottom-up
        for root, dirs, _files in os.walk(snapshot_dir, topdown=False):
            for name in dirs:
                try:
                    (Path(root) / name).rmdir()
                except OSError:
                    pass
        _prune_hf_cache_dirs(snapshot_dir)
        return freed

    # --- residency -------------------------------------------------------

    def get_bundle(self, model_id: str) -> SdxlBundle:
        """Heap-resident bundle for `model_id`, loading in flight on miss."""
        bundle = self._bundles.get(model_id)
        if bundle is not None:
            self._bundles.move_to_end(model_id)
            self._mark_active(model_id)
            return bundle

        path, _sha = self.resolve_path(model_id)
        self._check_architecture(model_id, path)

        holding = Holding(
            f"checkpoint {model_id}",
            weights_gb=6.8,
            work_gb=4.3,
            loaded=lambda: model_id in self._bundles,
            drop=lambda: self._drop_bundle(model_id),
            group=self.group,
            held_gb=lambda: self._held_gb(model_id),
        )
        self._keeper.add(holding)
        try:
            holding.before_load()
            if path.is_dir():
                bundle = load_sdxl_from_directory(path)
            else:
                bundle = load_sdxl_from_file(path)
        except BaseException:
            self._keeper.remove(holding)
            raise
        self._holdings[model_id] = holding
        self._bundles[model_id] = bundle
        self._mark_active(model_id)
        self._evict_overflow()
        return bundle

    def _held_gb(self, model_id: str) -> float:
        bundle = self._bundles.get(model_id)
        return 0.0 if bundle is None else bundle.held_gb

    def _mark_active(self, model_id: str) -> None:
        """This checkpoint is the active one and stays longest when idle."""
        for key, holding in self._holdings.items():
            if key == model_id:
                holding.idle_seconds = ACTIVE_IDLE_SECONDS
                self.group.mark(holding)
            else:
                holding.idle_seconds = HELPER_IDLE_SECONDS

    def _drop_bundle(self, model_id: str) -> None:
        self._bundles.pop(model_id, None)
        holding = self._holdings.pop(model_id, None)
        if holding is not None:
            self._keeper.remove(holding)

    def resident_bundle(self, model_id: str) -> SdxlBundle | None:
        """The bundle if currently heap-resident; never loads, never reorders."""
        return self._bundles.get(model_id)

    def _check_architecture(self, model_id: str, path: Path) -> None:
        header = read_safetensors_header(self._unet_header_file(path))
        arch = (
            classify_diffusers_unet(header)
            if path.is_dir()
            else classify_architecture(header)
        )
        if arch != "sdxl":
            raise UnsupportedArchitectureError(
                f"checkpoint {model_id!r} is {arch}; this backend serves SDXL base checkpoints only"
            )

    @staticmethod
    def _unet_header_file(path: Path) -> Path:
        if path.is_dir():
            from .loader import _component_files

            return _component_files(path, UNET_COMPONENT)[0]
        return path

    def _evict_overflow(self) -> None:
        while len(self._bundles) > self.settings.checkpoint_lru_cap:
            self._drop_bundle(next(iter(self._bundles)))

    @property
    def loaded_models(self) -> list[str]:
        return list(self._bundles.keys())

    # --- support assets ---------------------------------------------------

    def dmd2_lora_path(self, *, allow_network: bool = True) -> Path:
        """DMD2 4-step LoRA file (discovered by asset id), or raises."""
        return resolve_local(DMD2_LORA_SPEC) or ensure_asset(
            DMD2_LORA_SPEC, allow_network
        )


# Beside the verified component files, a folder-layout install needs the
# tokenizer, scheduler, and index files the loader consumes (everything
# else in the repo — sample images, alternate formats — is skipped).
_FOLDER_INSTALL_PATTERNS = [
    "model_index.json",
    "scheduler/*",
    "tokenizer/*",
    "tokenizer_2/*",
]


def _rmdir_if_empty(path: Path) -> bool:
    try:
        path.rmdir()
        return True
    except OSError:
        return False


def _prune_hf_cache_dirs(snapshot_dir: Path) -> None:
    """Prune a just-emptied snapshot dir; drop an emptied repo dir entirely.

    Only follows the HF hub layout (`models--org--name/snapshots/<commit>`);
    leaves anything else untouched. Dropping the repo dir removes its tiny
    `refs/` revision pointers and an emptied `blobs/` along the way.
    """
    if not _rmdir_if_empty(snapshot_dir):
        return
    snapshots = snapshot_dir.parent
    if snapshots.name != "snapshots" or not _rmdir_if_empty(snapshots):
        return
    repo = snapshots.parent
    if not repo.name.startswith("models--"):
        return
    refs = repo / "refs"
    if refs.is_dir():
        for pointer in refs.iterdir():
            pointer.unlink()
        refs.rmdir()
    _rmdir_if_empty(repo / "blobs")
    _rmdir_if_empty(repo)
