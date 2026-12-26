"""Backend settings: process-level configuration resolved once at startup.

Single-user local app: no queue, no auth. Every knob is an env override over a
sane local default so `pnpm serve` (which binds 127.0.0.1:8788) just works
against the Vite dev server.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_PORT = 8788
DEFAULT_LRU_CAP = 2


def _env_path(name: str, default: Path) -> Path:
    value = os.environ.get(name)
    return Path(value).expanduser().resolve() if value else default


@dataclass
class Settings:
    """Immutable-by-convention runtime configuration.

    models_root: configurable checkpoint/LoRA root; may point at an existing
        models directory (checkpoints + `loras/SDXL/`).
    """

    port: int = DEFAULT_PORT
    host: str = "127.0.0.1"
    models_root: Path = field(
        default_factory=lambda: _env_path(
            "MLXDRAW_MODELS_ROOT", Path.home() / ".mlx-draw" / "models"
        )
    )
    # SDXL checkpoints kept heap-resident; eviction drops the least-recently
    # used checkpoint (@doc docs/backend/model-management.md).
    checkpoint_lru_cap: int = DEFAULT_LRU_CAP
    # GPU memory the backend may use, in GB, to act like a smaller machine;
    # None for this machine's own (@doc docs/backend/memory-relief.md#the-budget).
    memory_budget_gb: float | None = None
    # Catalog candidates: TTL cache (memory + disk) over the live refresh;
    # the bundled snapshot is the permanent offline fallback.
    catalog_cache_path: Path = field(
        default_factory=lambda: _env_path(
            "MLXDRAW_CATALOG_CACHE",
            Path.home() / ".mlx-draw" / "catalog-cache.json",
        )
    )
    # The opt-in features the user enabled (models/features.py).
    features_path: Path = field(
        default_factory=lambda: _env_path(
            "MLXDRAW_FEATURES", Path.home() / ".mlx-draw" / "features.json"
        )
    )
    catalog_ttl_hours: int = int(
        os.environ.get("MLXDRAW_CATALOG_TTL_HOURS", "24")
    )
    # Live Hub refresh toggle; when off, only the disk cache / bundled
    # snapshot are served (used by tests and offline setups).
    catalog_live: bool = os.environ.get("MLXDRAW_CATALOG_LIVE", "1") not in (
        "0",
        "false",
        "False",
    )
    # Startup support-asset bootstrap (daemon thread downloads missing
    # assets at app creation); off for tests and offline setups.
    bootstrap_assets: bool = os.environ.get("MLXDRAW_BOOTSTRAP_ASSETS", "1") not in (
        "0",
        "false",
        "False",
    )
    # Vite dev origins allowed by CORS; the regex additionally allows the dev
    # server on any host (e.g. a LAN IP opened from another machine) and on the
    # ports Vite moves on to when several frontends run at once.
    cors_origins: list[str] = field(
        default_factory=lambda: os.environ.get(
            "MLXDRAW_CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
        ).split(",")
    )
    cors_origin_regex: str = os.environ.get(
        "MLXDRAW_CORS_ORIGIN_REGEX", r"http://.*:517\d"
    )

    @classmethod
    def from_env(cls) -> Settings:
        env = os.environ
        return cls(
            port=int(env.get("MLXDRAW_PORT", DEFAULT_PORT)),
            host=env.get("MLXDRAW_HOST", "127.0.0.1"),
            checkpoint_lru_cap=int(
                env.get("MLXDRAW_CHECKPOINT_LRU_CAP", DEFAULT_LRU_CAP)
            ),
        )
