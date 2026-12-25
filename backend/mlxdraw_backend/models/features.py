"""Opt-in features: which support asset each one needs, and what is enabled.

Generation, redraw refinement, previews, SFW screening and Magic Mask work
with the support assets every start fetches. The features here need a large
extra model, so their asset is downloaded only after the user enables the
feature (@doc docs/backend/features.md).

The enabled set is a small JSON file, so an interrupted download continues
at the next start. Whether a feature works is always decided by its asset's
presence, never by this file.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger("mlxdraw.features")


@dataclass(frozen=True)
class Feature:
    """One opt-in feature: its support-asset key and the download size."""

    asset: str
    download_bytes: int


FEATURES: dict[str, Feature] = {
    "captions": Feature("vlm", 1_749_079_691),
    "voice": Feature("asr", 1_010_772_242),
    "replace": Feature("controlnet", 2_513_342_408),
    "turn3d": Feature("geometry", 5_003_060_886),
}

# Support assets that are fetched only for an enabled feature.
OPT_IN_ASSETS = frozenset(feature.asset for feature in FEATURES.values())


class EnabledFeatures:
    """The persisted set of features the user enabled."""

    def __init__(self, path: Path) -> None:
        self._path = path

    def load(self) -> set[str]:
        try:
            stored = json.loads(self._path.read_text())["enabled"]
            return {key for key in stored if key in FEATURES}
        except FileNotFoundError:
            return set()
        except (OSError, ValueError, KeyError, TypeError) as exc:
            logger.warning("ignoring unreadable %s: %s", self._path, exc)
            return set()

    def add(self, keys: Iterable[str]) -> None:
        enabled = self.load() | set(keys)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(json.dumps({"enabled": sorted(enabled)}, indent=2) + "\n")
