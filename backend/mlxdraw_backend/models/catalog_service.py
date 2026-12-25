"""Catalog service: refresh, TTL caching (memory + disk), snapshot fallback.

`GET /models/catalog` is served through this service:

1. In-memory state inside the TTL → instant.
2. On-disk cache (JSON, refreshed timestamps + verified pins) inside the
   TTL, or stale but present when offline → the last refresh, served
   offline.
3. Live refresh: ONE provenance-filtered Hub list call, then local
   filtering (`models.discovery`).
4. Bundled snapshot: the permanent fallback when no cache exists and the
   refresh is unavailable.

Text search and pagination are always live calls on top of that (the disk
cache serves the un-searched listing only): `search_entries` passes the
search term and page cursor straight to the Hub, offline-degrading to the
bundled snapshot's matching entries. The listing's next-page cursor is
captured alongside the entries so the UI can page through more results
without a search.

Verified download pins and verified byte sizes are recorded on the same
disk cache, so a verification's content hash and size survive restarts.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

from ..core.settings import Settings
from .catalog import BUNDLED_CATALOG, CatalogEntry, CatalogState, entry_id
from .discovery import DEFAULT_LIMIT, Candidate, refresh_candidates
from .verify import VerificationResult

logger = logging.getLogger(__name__)

SOURCE_LIVE = "live"
SOURCE_CACHE = "cache"
SOURCE_SNAPSHOT = "snapshot"

# Disk-cache payload version: readers discard files written by older
# schemas instead of serving entries that miss newer fields or carry a
# superseded candidate shape (e.g. pre-download-count entries, or
# .bin-component repos wrongly listed as folder candidates). Bump when the
# raw entry shape or the discovery filter changes.
CACHE_SCHEMA = 3


class CatalogService:
    """Owns the candidate list: refresh + cache + fallback + verified pins."""

    def __init__(
        self,
        settings: Settings,
        refresh=None,
    ):
        self.settings = settings
        self._refresh = refresh or refresh_candidates
        self._state: CatalogState | None = None
        self._loaded_at: datetime | None = None
        self._loaded_from_disk: bool = False
        self._verifications: dict[str, VerificationResult] = {}

    # --- listing ----------------------------------------------------------

    def entries(self) -> tuple[list[CatalogEntry], str, str | None]:
        """(entries, serving source, next live page cursor) — never raises
        for network. The cursor is the Hub token for the listing's next page
        (None = last page / unavailable)."""
        state, source = self._state_for_serving()
        return self._merge_bundled(state.entries), source, state.next_cursor

    def search_entries(
        self, search: str, cursor: str | None = None
    ) -> tuple[list[CatalogEntry], str, str | None]:
        """One live search page: (entries, source, next cursor).

        Always a live Hub call — the TTL/disk cache serves the un-searched
        listing only. The Hub's substring match on repo ids is combined with
        the provenance filter, then the bundled snapshot's matching entries
        are merged in front. A failed cursor request retries the same search
        from page 1 (Hub page cursors expire); offline, the bundled matches
        are served as the fallback.
        """
        try:
            page = self._refresh(DEFAULT_LIMIT, search=search, cursor=cursor)
        except Exception:  # noqa: BLE001 — degrade to bundled matches
            if cursor:
                return self.search_entries(search)
            return self._bundled_matches(search), SOURCE_SNAPSHOT, None
        return self._merge_search(page.candidates, search), SOURCE_LIVE, page.next_cursor

    def get_entry(self, entry_id_: str) -> CatalogEntry | None:
        for entry in self._all_entries():
            if entry.id == entry_id_:
                return entry
        return None

    def _all_entries(self) -> list[CatalogEntry]:
        state, _ = self._state_for_serving()
        return self._merge_bundled(state.entries)

    def _merge_bundled(self, discovered: list[dict]) -> list[CatalogEntry]:
        bundled = list(BUNDLED_CATALOG)
        bundled_pairs = {(e.repo_id, e.filename) for e in bundled}
        seen = {e.id for e in bundled}
        for raw in discovered:
            entry = self._entry_from_raw(raw)
            if (entry.repo_id, entry.filename) in bundled_pairs:
                continue  # the bundled entry already covers this file
            if entry.id in seen:
                continue
            seen.add(entry.id)
            bundled.append(entry)
        return bundled

    @staticmethod
    def _entry_from_raw(raw: dict) -> CatalogEntry:
        return CatalogEntry(
            id=raw["id"],
            title=raw["title"],
            repo_id=raw["repo_id"],
            filename=raw["filename"],
            layout=raw["layout"],
            size_bytes=raw.get("size_bytes"),
            sha256=raw.get("sha256"),
            downloads=raw.get("downloads"),
            flagged=tuple(raw.get("flagged", ())),
        )

    def _state_for_serving(self) -> tuple[CatalogState, str]:
        ttl = timedelta(hours=self.settings.catalog_ttl_hours)
        now = datetime.now(UTC)

        if self._state is not None and self._loaded_at and now - self._loaded_at < ttl:
            return self._state, SOURCE_CACHE if self._loaded_from_disk else SOURCE_LIVE

        disk = self._load_disk()
        if disk is not None and disk.refreshed_at:
            loaded = _parse(disk.refreshed_at)
            if loaded is not None and now - loaded < ttl:
                self._state, self._loaded_at, self._loaded_from_disk = disk, now, True
                return disk, SOURCE_CACHE

        if not self.settings.catalog_live:
            return self._snapshot_state(), SOURCE_SNAPSHOT

        try:
            fresh = self._refresh_to_state()
        except Exception as exc:  # noqa: BLE001 — degrade to cache/snapshot
            logger.warning("catalog refresh failed: %s", exc)
            if disk is not None:
                self._state, self._loaded_at, self._loaded_from_disk = disk, now, True
                return disk, SOURCE_CACHE
            return self._snapshot_state(), SOURCE_SNAPSHOT

        self._state, self._loaded_at, self._loaded_from_disk = fresh, now, False
        self._save_disk(fresh)
        return fresh, SOURCE_LIVE

    def _snapshot_state(self) -> CatalogState:
        state = CatalogState()
        state.pins = {e.id: e.sha256 for e in BUNDLED_CATALOG if e.sha256}
        return state

    def _refresh_to_state(self) -> CatalogState:
        page = self._refresh(DEFAULT_LIMIT)
        state = CatalogState(
            refreshed_at=datetime.now(UTC).isoformat(),
            pins=dict(self._state.pins) if self._state else self._load_disk_pins(),
            sizes=dict(self._state.sizes) if self._state else self._load_disk_sizes(),
            next_cursor=page.next_cursor,
        )
        for candidate in page.candidates:
            state.entries.append(self._candidate_raw(candidate))
        return state

    def _bundled_matches(self, search: str) -> list[CatalogEntry]:
        """Bundled entries whose repo id or title contains the search text."""
        needle = search.lower()
        return [
            e
            for e in BUNDLED_CATALOG
            if needle in e.repo_id.lower() or needle in e.title.lower()
        ]

    def _merge_search(
        self, candidates: list[Candidate], search: str
    ) -> list[CatalogEntry]:
        """Bundled search matches first, then discovered candidates (deduped)."""
        bundled = self._bundled_matches(search)
        bundled_pairs = {(e.repo_id, e.filename) for e in bundled}
        seen = {e.id for e in bundled}
        out = list(bundled)
        for candidate in candidates:
            entry = self._entry_from_raw(self._candidate_raw(candidate))
            if (entry.repo_id, entry.filename) in bundled_pairs:
                continue
            if entry.id in seen:
                continue
            seen.add(entry.id)
            out.append(entry)
        return out

    @staticmethod
    def _candidate_raw(candidate: Candidate) -> dict:
        """One discovery candidate → the raw dict shape entries are stored as."""
        return {
            "id": entry_id(candidate.repo_id, candidate.filename),
            "title": candidate.repo_id.rsplit("/", 1)[-1],
            "repo_id": candidate.repo_id,
            "filename": candidate.filename,
            "layout": candidate.layout,
            "size_bytes": None,
            "sha256": None,
            "downloads": candidate.downloads,
            "flagged": list(candidate.flagged),
        }

    # --- verification bookkeeping -----------------------------------------

    def record_verification(self, result: VerificationResult) -> None:
        """Persist the verified content hash and size; cache the full result."""
        self._verifications[result.entry_id] = result
        state = self._ensure_state()
        changed = False
        if result.content_hash:
            state.pins[result.entry_id] = result.content_hash
            changed = True
        if result.size_bytes:
            state.sizes[result.entry_id] = result.size_bytes
            changed = True
        if changed:
            self._save_disk(state)

    def verification(self, entry_id_: str) -> VerificationResult | None:
        return self._verifications.get(entry_id_)

    def pin_for(self, entry: CatalogEntry) -> str | None:
        """The entry's download pin: bundled sha, or the verified hash."""
        if entry.sha256:
            return entry.sha256
        return self._ensure_state().pins.get(entry.id)

    def size_for(self, entry: CatalogEntry) -> int | None:
        """The entry's size: the verification result, the persisted verified
        size, or the bundled entry's own byte count."""
        result = self._verifications.get(entry.id)
        if result is not None and result.size_bytes:
            return result.size_bytes
        persisted = self._ensure_state().sizes.get(entry.id)
        return persisted or entry.size_bytes

    # --- disk cache --------------------------------------------------------

    def _cache_path(self) -> Path:
        return self.settings.catalog_cache_path

    def _load_disk(self) -> CatalogState | None:
        try:
            raw = json.loads(self._cache_path().read_text())
        except (OSError, ValueError):
            return None
        if raw.get("schema") != CACHE_SCHEMA:
            return None  # pre-schema cache: no download counts; force refresh
        state = CatalogState(
            entries=raw.get("entries", []),
            pins=raw.get("pins", {}),
            sizes=raw.get("sizes", {}),
            refreshed_at=raw.get("refreshed_at"),
            next_cursor=raw.get("next_cursor"),
        )
        return state

    def _load_disk_pins(self) -> dict[str, str]:
        disk = self._load_disk()
        return dict(disk.pins) if disk else {}

    def _load_disk_sizes(self) -> dict[str, int]:
        disk = self._load_disk()
        return dict(disk.sizes) if disk else {}

    def _save_disk(self, state: CatalogState) -> None:
        path = self._cache_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(
                json.dumps(
                    {
                        "schema": CACHE_SCHEMA,
                        "entries": state.entries,
                        "pins": state.pins,
                        "sizes": state.sizes,
                        "refreshed_at": state.refreshed_at,
                        "next_cursor": state.next_cursor,
                    }
                )
            )
        except OSError as exc:
            logger.warning("catalog disk cache write failed: %s", exc)

    def _ensure_state(self) -> CatalogState:
        if self._state is None:
            self._state = self._load_disk() or self._snapshot_state()
            self._loaded_at = datetime.now(UTC)
            self._loaded_from_disk = True
        return self._state


def _parse(value: str) -> datetime | None:
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None
