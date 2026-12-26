"""Model catalog: candidate entries, the bundled snapshot, and id scheme.

The catalog is the UI's option list of HF-resolvable SDXL checkpoints.
Candidates come from two tiers (@doc docs/backend/model-management.md):

- **Live discovery** at refresh time: one provenance-filtered Hub listing
  call plus local name/tag-based filtering (`models.discovery`).
- **Bundled snapshot** below: the permanent offline fallback, shipped with
  the backend. Its entries carry verified sha256 pins and were checked
  against the Hub API at build time.

Per-entry compatibility facts (architecture, embedded weights, content
hash) are captured on demand by verification (`models.verify`), never at
listing time.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

LAYOUT_SINGLE_FILE = "single_file"
LAYOUT_FOLDER = "folder"


def entry_id(repo_id: str, filename: str | None) -> str:
    """Stable API id for a catalog candidate (slug of repo + file)."""
    raw = f"{repo_id}/{filename}" if filename else repo_id
    return re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")


@dataclass(frozen=True)
class CatalogEntry:
    """One HF-resolvable SDXL checkpoint candidate.

    `filename` is the single-file ldm safetensors inside the repo, or None
    for a folder-layout (diffusers-style) repo. `sha256` is the download
    pin: a verified value for bundled entries, or the content hash captured
    at verification time for discovered entries. `flagged` carries the
    matched distillation keywords — advisory only; flagged entries stay
    selectable and downloadable. `downloads` is the Hub's last-month
    download count at listing time (None for bundled entries and count
    sources that omit it).
    """

    id: str
    title: str
    repo_id: str
    filename: str | None
    layout: str = LAYOUT_SINGLE_FILE
    size_bytes: int | None = None
    sha256: str | None = None
    downloads: int | None = None
    flagged: tuple[str, ...] = ()
    bundled: bool = False
    notes: str = ""


def _bundled(
    entry_id_: str,
    title: str,
    repo_id: str,
    filename: str,
    size_bytes: int,
    sha256: str,
    notes: str = "",
) -> CatalogEntry:
    return CatalogEntry(
        id=entry_id_,
        title=title,
        repo_id=repo_id,
        filename=filename,
        layout=LAYOUT_SINGLE_FILE,
        size_bytes=size_bytes,
        sha256=sha256,
        bundled=True,
        notes=notes,
    )


BUNDLED_CATALOG: tuple[CatalogEntry, ...] = (
    _bundled(
        "juggernaut-xl-ragnarok",
        "Juggernaut XL Ragnarok",
        "Kandoo/Juggernaut-XL-Ragnarok",
        "juggernautXL_ragnarok.safetensors",
        7105350162,
        "dd08fa32f98d05a2443ca1419e46df1575a0811f6e3b246d9dd47ff20f5eb66a",
        notes="Recommended on the first start.",
    ),
    _bundled(
        "nova-anime-xl-il-v18",
        "Nova Anime XL IL v18",
        "frankjoshua/novaAnimeXL_ilV180",
        "novaAnimeXL_ilV180.safetensors",
        6939094236,
        "a6b545d4776ccf1617091170be643e2c9a43877f9687c9224d8116c80f817d4d",
        notes="Recommended on the first start.",
    ),
    _bundled(
        "dynavision-xl-v0.6.1",
        "DynaVision XL 0.6.1",
        "Simplicity-Ai/DynaVisionXL",
        "DynaVisionXL_0.6.safetensors",
        6938041130,
        "d559ddef2787ed909d75ceb6b552f7c807fb30d2e4d5141eebd3c901025443a6",
        notes="Recommended on the first start.",
    ),
    _bundled(
        "sdxl-base-1.0",
        "SDXL Base 1.0",
        "stabilityai/stable-diffusion-xl-base-1.0",
        "sd_xl_base_1.0.safetensors",
        6938078334,
        "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b",
        notes="Reference base checkpoint; exercised end-to-end by the build validation.",
    ),
    _bundled(
        "realvisxl-v5.0",
        "RealVisXL V5.0 (fp16)",
        "SG161222/RealVisXL_V5.0",
        "RealVisXL_V5.0_fp16.safetensors",
        6938065488,
        "6a35a7855770ae9820a3c931d4964c3817b6d9e3c6f9c4dabb5b3a94e5643b80",
    ),
    _bundled(
        "realvisxl-v4.0",
        "RealVisXL V4.0",
        "SG161222/RealVisXL_V4.0",
        "RealVisXL_V4.0.safetensors",
        6938040706,
        "912c9dc74f5855175c31a7993f863a043ac8dcc31732b324cd05d75cd7e16844",
    ),
    _bundled(
        "cyberrealisticxl-play-v1.0",
        "CyberRealistic XL Play V1.0",
        "cyberdelia/CyberRealisticXL",
        "CyberRealisticXLPlay_V1.0.safetensors",
        6938040682,
        "a402f8aa0e5c27a8d9893c1c641058ddfabc3139427684815b39ca5bd8727a97",
    ),
)


@dataclass
class CatalogState:
    """Serializable catalog payload: entries + per-entry verification pins.

    Written to the disk cache at refresh/verification time so repeat
    listings are instant, the last refresh is served offline, and verified
    download pins survive restarts.
    """

    entries: list[dict] = field(default_factory=list)
    pins: dict[str, str] = field(default_factory=dict)  # entry id -> sha256
    sizes: dict[str, int] = field(default_factory=dict)  # entry id -> verified bytes
    refreshed_at: str | None = None
    # Opaque Hub next-page token captured at refresh time; lets the UI page
    # through more results without a search. Cursors expire, so it is a hint,
    # not a guarantee.
    next_cursor: str | None = None
