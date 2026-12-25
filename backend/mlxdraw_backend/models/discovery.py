"""Live catalog discovery: one provenance-filtered Hub call + local filtering.

Discovery is a single metadata-only Hub list request filtered to models
declaring SDXL base as their lineage. Everything after that call is local on
the response: a structural exclusion list by name, and advisory distillation
keyword flags. No per-file network work happens at listing time — per-entry
compatibility facts come later from header verification (`models.verify`).

A text search (Hub substring match on repo ids) and cursor-based pagination
(the Link header's next-page token, not a numeric offset) pass through to
the same Hub surface; every page still runs through the same local filter.

Both keyword sets match on letter boundaries so underscore joins count
(`Lightning_4S` flags `lightning`; plain `\b` boundaries would miss it).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

from .catalog import LAYOUT_FOLDER, LAYOUT_SINGLE_FILE

# Distillation / few-step families — fused distillation is invisible in
# weight keys, so the flag rides on repo/file names, tags, and card text.
# Flagged entries stay selectable and downloadable; the first-load
# validation catches structural problems on run.
SUSPECT_PATTERN = re.compile(
    r"(?<![a-z])(turbo|hyper|lcm|dmd2?|lightning|consistency|distill(?:ed|ation)?)(?![a-z])",
    re.IGNORECASE,
)

# Names that are never a base SDXL checkpoint (structural exclusions):
# control families, adapters, VAEs, refiners, text-encoder, upscaler and
# embedding artifacts. Excluded candidates are dropped, not flagged.
EXCLUSION_KEYWORDS: tuple[str, ...] = (
    "controlnet",
    "openpose",
    "canny",
    "depth",
    "tile",
    "union",
    "pose",
    "ipadapter",
    "lora",
    "vae",
    "refiner",
    "clip",
    "upscaler",
    "gan",
    "inpaint",
    "embed",
    "adapter",
    "t2i",
    "gguf",
)

# The provenance filter: one lineage, metadata only.
PROVENANCE_BASE_MODEL = "stabilityai/stable-diffusion-xl-base-1.0"
DEFAULT_LIMIT = 50

# Folder-layout support check: the loader mmaps safetensors components only,
# so a diffusers-style repo qualifies as a folder candidate only when its
# UNet component is safetensors (fp32, fp16, or sharded). Repos whose
# components are PyTorch `.bin` pickles fall back to their root-level
# single-file checkpoint instead — often the better-shaped copy anyway.
UNET_SAFETENSORS_FILES = (
    "unet/diffusion_pytorch_model.safetensors",
    "unet/diffusion_pytorch_model.fp16.safetensors",
)


def _folder_supported(siblings) -> bool:
    """True when the repo's UNet component exists as safetensors."""
    unet_files = {
        s.rfilename
        for s in siblings
        if s.rfilename is not None and s.rfilename.startswith("unet/")
    }
    return any(f in UNET_SAFETENSORS_FILES for f in unet_files) or any(
        f.startswith("unet/diffusion_pytorch_model-") and f.endswith(".safetensors")
        for f in unet_files
    )

# The listing endpoint: hit the Hub REST surface directly (one metadata GET)
# with `sort=downloads` (descending by default; the `direction` param is a
# server-side no-op), so the request shape does not track hub-client release
# drift.
HUB_API_MODELS_URL = "https://huggingface.co/api/models"


@dataclass(frozen=True)
class Candidate:
    """One discovery candidate before catalog-entry assembly."""

    repo_id: str
    filename: str | None  # None for folder-layout repos
    layout: str
    downloads: int | None
    flagged: tuple[str, ...]


@dataclass(frozen=True)
class DiscoveryPage:
    """One discovery page: filtered candidates + the Hub's next-page cursor."""

    candidates: list[Candidate] = field(default_factory=list)
    next_cursor: str | None = None


def _next_cursor_from_link(link: str | None) -> str | None:
    """The opaque `cursor` query param of a `Link: ...; rel="next"` header.

    The Hub paginates with cursor links, not numeric offsets: each page's
    response carries a Link header for the following page when more results
    exist. Cursors are opaque and expire — treat them as single-use tokens.
    """
    if not link:
        return None
    for part in link.split(","):
        if 'rel="next"' not in part:
            continue
        start, end = part.find("<"), part.find(">")
        if start == -1 or end == -1:
            continue
        cursor = parse_qs(urlparse(part[start + 1 : end]).query).get("cursor")
        if cursor:
            return cursor[0]
    return None


def _card_text(model) -> str:
    if model.card_data is None:
        return ""
    try:
        return json.dumps(model.card_data.to_dict(), default=str)
    except AttributeError:
        return json.dumps(model.card_data, default=str)


def flags_for(repo_id: str, filename: str | None, tags, card_text: str) -> tuple[str, ...]:
    """Matched distillation keywords over repo/file names, tags, and card."""
    hay = " | ".join(
        [repo_id, filename or "", " ".join(tags or []), card_text]
    )
    return tuple(sorted({m.group(0).lower() for m in SUSPECT_PATTERN.finditer(hay)}))


def _excluded(*texts: str) -> bool:
    hay = " ".join(t.lower() for t in texts if t)
    return any(k in hay for k in EXCLUSION_KEYWORDS)


def candidates_from_models(models) -> list[Candidate]:
    """Filter a Hub listing response into catalog candidates (pure, offline).

    One primary candidate per repo keeps the list diverse: the whole repo
    when it carries a diffusers `model_index.json` AND safetensors UNet
    components (folder layout — the format community mirrors publish), or
    the first root-level single-file safetensors otherwise. Repos whose
    name or card text hits the structural exclusion list are dropped
    entirely.
    """
    out: list[Candidate] = []
    for model in models:
        card_text = _card_text(model)
        if _excluded(model.id, card_text):
            continue
        repo_flags = flags_for(model.id, None, getattr(model, "tags", None), card_text)
        siblings = list(model.siblings or [])
        if any(s.rfilename == "model_index.json" for s in siblings) and _folder_supported(
            siblings
        ):
            out.append(
                Candidate(
                    repo_id=model.id,
                    filename=None,
                    layout=LAYOUT_FOLDER,
                    downloads=getattr(model, "downloads", None),
                    flagged=repo_flags,
                )
            )
            continue
        for sibling in siblings:
            fname = sibling.rfilename
            if "/" in fname or not fname.endswith(".safetensors"):
                continue
            if _excluded(fname):
                continue
            file_flags = flags_for(model.id, fname, (), "")
            out.append(
                Candidate(
                    repo_id=model.id,
                    filename=fname,
                    layout=LAYOUT_SINGLE_FILE,
                    downloads=getattr(model, "downloads", None),
                    flagged=tuple(sorted(set(repo_flags) | set(file_flags))),
                )
            )
            break
    out.sort(key=lambda c: c.downloads or 0, reverse=True)
    return out


def _listing_model(row: dict) -> SimpleNamespace:
    """One Hub listing JSON row -> the attribute shape the filter consumes."""
    return SimpleNamespace(
        id=row.get("id"),
        siblings=[
            SimpleNamespace(rfilename=s.get("rfilename"))
            for s in row.get("siblings") or []
        ],
        downloads=row.get("downloads"),
        tags=row.get("tags") or [],
        card_data=row.get("cardData"),
    )


def refresh_candidates(
    limit: int = DEFAULT_LIMIT,
    search: str | None = None,
    cursor: str | None = None,
) -> DiscoveryPage:
    """One Hub list call (metadata only) → filtered candidates + next cursor.

    `search` is the Hub's own substring match on repo ids; `cursor` resumes
    a listing from a previously returned page token. Both are passed
    straight through on top of the provenance filter, so a search or
    follow-up page is still restricted to SDXL-base-lineage models and
    filtered by the same local exclusion/flag pass.
    """
    import requests

    from .verify import CatalogUnreachableError

    params: dict[str, str | int] = {
        "filter": f"base_model:{PROVENANCE_BASE_MODEL}",
        "sort": "downloads",
        "direction": -1,
        "limit": limit,
        "full": "true",
    }
    if search:
        params["search"] = search
    if cursor:
        params["cursor"] = cursor
    try:
        response = requests.get(HUB_API_MODELS_URL, params=params, timeout=30)
        response.raise_for_status()
        rows = response.json()
    except requests.RequestException as exc:
        raise CatalogUnreachableError(f"Hub listing request failed: {exc}") from exc
    if not isinstance(rows, list):
        raise CatalogUnreachableError("Hub listing returned an unexpected payload")
    candidates = candidates_from_models([_listing_model(row) for row in rows])
    return DiscoveryPage(candidates, _next_cursor_from_link(response.headers.get("Link")))
