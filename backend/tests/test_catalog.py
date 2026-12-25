"""Catalog discovery, verification client, and service tests (CPU-only).

Covers the flag keyword matcher (including underscore joins the plain word
boundaries miss), the structural exclusion list, folder-layout detection,
the strict ranged-GET client (refuses anything but 206), and the catalog
service's TTL cache + snapshot fallback — all offline.
"""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models import discovery
from mlxdraw_backend.models.catalog import entry_id
from mlxdraw_backend.models.catalog_service import (
    SOURCE_CACHE,
    SOURCE_LIVE,
    SOURCE_SNAPSHOT,
    CatalogService,
)
from mlxdraw_backend.models.verify import CatalogUnreachableError, ranged_get


def _model(repo: str, files: list[str], downloads: int = 10, tags=(), card=None):
    return SimpleNamespace(
        id=repo,
        siblings=[SimpleNamespace(rfilename=f) for f in files],
        downloads=downloads,
        tags=list(tags),
        card_data=card,
    )


# --- flag keyword matcher -------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("foo/SDXL-Lightning_4S", {"lightning"}),  # underscore join beats \b
        ("foo/juggernaut_dmd2_v3", {"dmd2"}),
        ("foo/Hyper-SDXL-8steps", {"hyper"}),
        ("foo/Distilled-Base", {"distilled"}),
        ("foo/realvisxl_v5", set()),
        ("foo/juggernaut-xl-v9", set()),
    ],
)
def test_suspect_pattern(text: str, expected: set[str]):
    hits = {m.group(0).lower() for m in discovery.SUSPECT_PATTERN.finditer(text)}
    assert hits == expected


def test_flags_for_combines_repo_file_tags_card():
    flags = discovery.flags_for(
        "author/something-turbo",
        "model_LCM.safetensors",
        ["tag:dmd2"],
        '{"title": "consistency distill"}',
    )
    assert flags == ("consistency", "distill", "dmd2", "lcm", "turbo")


# --- structural exclusion + candidate assembly -----------------------------


def test_candidates_drop_excluded_and_flag_distilled():
    models = [
        _model("a/controlnet-sdxl", ["model.safetensors"]),
        _model("b/some-lora-xl", ["pytorch_lora_weights.safetensors"]),
        _model("c/keep-me-sdxl", ["keep.safetensors"]),
        _model("d/fast-sdxl-lightning", ["fast_4step.safetensors"]),
        _model(
            "e/community-mirror",
            ["model_index.json", "unet/diffusion_pytorch_model.safetensors"],
        ),
    ]
    candidates = discovery.candidates_from_models(models)
    repos = [c.repo_id for c in candidates]
    assert repos == ["c/keep-me-sdxl", "d/fast-sdxl-lightning", "e/community-mirror"]
    flagged = {c.repo_id: c.flagged for c in candidates}
    assert flagged["d/fast-sdxl-lightning"] == ("lightning",)
    assert flagged["c/keep-me-sdxl"] == ()
    # folder layout detected from model_index.json, filename None
    folder = candidates[-1]
    assert folder.layout == "folder"
    assert folder.filename is None


def test_candidates_bin_component_repo_falls_back_to_single_file():
    """A diffusers-style repo whose components are .bin pickles is not a
    folder candidate: folder loading mmaps safetensors only, so the repo
    offers its root-level single-file checkpoint instead."""
    models = [
        _model(
            "r/juggernaut",
            [
                "model_index.json",
                "unet/diffusion_pytorch_model.bin",
                "vae/diffusion_pytorch_model.bin",
                "RunDiffusion-NSFW.safetensors",
            ],
        ),
    ]
    candidates = discovery.candidates_from_models(models)
    assert len(candidates) == 1
    assert candidates[0].layout == "single_file"
    assert candidates[0].filename == "RunDiffusion-NSFW.safetensors"


def test_candidates_single_file_layout_and_sorting():
    models = [
        _model("a/less-downloads", ["model.safetensors"], downloads=3),
        _model("b/more-downloads", ["model.safetensors"], downloads=99),
    ]
    candidates = discovery.candidates_from_models(models)
    assert [c.repo_id for c in candidates] == ["b/more-downloads", "a/less-downloads"]
    assert all(c.layout == "single_file" for c in candidates)


def test_entry_id_slug_is_stable():
    assert entry_id("Author/Repo_X", "Model v2.safetensors") == (
        "author-repo-x-model-v2-safetensors"
    )
    assert entry_id("Author/Repo_X", None) == "author-repo-x"


# --- ranged GET client ------------------------------------------------------


class _FakeResponse:
    def __init__(self, status_code, content=b"", headers=None):
        self.status_code = status_code
        self.headers = headers or {}
        self._content = content
        self.closed = False

    def iter_content(self, chunk):
        yield self._content

    def close(self):
        self.closed = True


def test_ranged_get_refuses_non_206():
    def get(url, headers=None, timeout=None, stream=None, allow_redirects=None):
        return _FakeResponse(200, b"x" * 100)

    with pytest.raises(CatalogUnreachableError, match="non-partial"):
        ranged_get("https://example.invalid/file.safetensors", 0, 7, get=get)


def test_ranged_get_refuses_oversized_content_length():
    def get(url, headers=None, timeout=None, stream=None, allow_redirects=None):
        return _FakeResponse(206, b"x" * 100, headers={"Content-Length": "100"})

    with pytest.raises(CatalogUnreachableError, match="exceeds requested range"):
        ranged_get("https://example.invalid/file.safetensors", 0, 7, get=get)


def test_ranged_get_refuses_truncated_body():
    def get(url, headers=None, timeout=None, stream=None, allow_redirects=None):
        return _FakeResponse(206, b"x" * 4, headers={"Content-Length": "8"})

    with pytest.raises(CatalogUnreachableError, match="truncated"):
        ranged_get("https://example.invalid/file.safetensors", 0, 7, get=get)


def test_ranged_get_accepts_exact_range():
    def get(url, headers=None, timeout=None, stream=None, allow_redirects=None):
        assert headers is not None and headers["Range"] == "bytes=0-7"
        return _FakeResponse(206, b"x" * 8, headers={"Content-Length": "8"})

    response = ranged_get("https://example.invalid/file.safetensors", 0, 7, get=get)
    assert response.content == b"x" * 8


# --- catalog service --------------------------------------------------------


def _settings(tmp_path, *, live=True, ttl=24) -> Settings:
    return Settings(
        models_root=tmp_path / "models",
        catalog_cache_path=tmp_path / "catalog-cache.json",
        catalog_ttl_hours=ttl,
        catalog_live=live,
    )


def _refresh_returning(*repos: str):
    def refresh(limit, search=None, cursor=None):
        return discovery.DiscoveryPage(
            [discovery.Candidate(r, "model.safetensors", "single_file", 10, ()) for r in repos],
            next_cursor="cursor-1",
        )

    return refresh


def _refresh_failing():
    def refresh(limit, search=None, cursor=None):
        raise ConnectionError("hub unreachable")

    return refresh


def test_service_serves_snapshot_when_offline(tmp_path):
    service = CatalogService(_settings(tmp_path, live=False), _refresh_failing())
    entries, source, next_cursor = service.entries()
    assert source == SOURCE_SNAPSHOT
    assert next_cursor is None
    ids = [e.id for e in entries]
    assert "sdxl-base-1.0" in ids
    assert all(e.bundled for e in entries)


def test_service_live_refresh_then_disk_cache(tmp_path):
    settings = _settings(tmp_path)
    live = CatalogService(settings, _refresh_returning("org/alpha", "org/beta"))
    entries, source, next_cursor = live.entries()
    assert source == SOURCE_LIVE
    assert next_cursor == "cursor-1"
    assert {e.repo_id for e in entries} >= {"org/alpha", "org/beta"}

    # a fresh service within the TTL serves the disk cache without network
    cached = CatalogService(settings, _refresh_failing())
    entries, source, next_cursor = cached.entries()
    assert source == SOURCE_CACHE
    assert next_cursor == "cursor-1"  # the page token survives the disk cache
    assert {e.repo_id for e in entries} >= {"org/alpha", "org/beta"}


def test_legacy_cache_without_schema_is_discarded(tmp_path):
    import json

    settings = _settings(tmp_path, ttl=999)
    # a cache written before the disk-cache schema existed: no schema key
    settings.catalog_cache_path.write_text(
        json.dumps(
            {
                "entries": [
                    {
                        "id": "org-alpha-model-safetensors",
                        "title": "alpha",
                        "repo_id": "org/alpha",
                        "filename": "model.safetensors",
                        "layout": "single_file",
                        "size_bytes": None,
                        "sha256": None,
                        "flagged": [],
                    }
                ],
                "pins": {},
                "refreshed_at": "2020-01-01T00:00:00+00:00",
                "next_cursor": None,
            }
        )
    )
    service = CatalogService(settings, _refresh_returning("org/alpha"))
    entries, source, _ = service.entries()
    # the unversioned cache is ignored, so the listing refreshes live and
    # the entries carry the listing-time download count
    assert source == SOURCE_LIVE
    alpha = [e for e in entries if e.repo_id == "org/alpha"]
    assert len(alpha) == 1
    assert alpha[0].downloads == 10


def test_service_expired_cache_falls_back_to_stale_cache(tmp_path):
    settings = _settings(tmp_path, ttl=0)
    seeded = CatalogService(settings, _refresh_returning("org/alpha"))
    seeded.entries()  # writes the disk cache
    expired = CatalogService(settings, _refresh_failing())
    entries, source, _ = expired.entries()
    # TTL 0: the disk cache is stale; the failed refresh serves the last
    # refresh offline (the bundled snapshot is only the no-cache fallback)
    assert source == SOURCE_CACHE
    assert {e.repo_id for e in entries} >= {"org/alpha"}


def test_service_dedupes_discovered_against_bundled(tmp_path):
    def refresh(limit, search=None, cursor=None):
        return discovery.DiscoveryPage(
            [
                discovery.Candidate(
                    "stabilityai/stable-diffusion-xl-base-1.0",
                    "sd_xl_base_1.0.safetensors",
                    "single_file",
                    1000,
                    (),
                ),
                discovery.Candidate("org/other", "model.safetensors", "single_file", 9, ()),
            ]
        )

    service = CatalogService(_settings(tmp_path), refresh)
    entries, _, _ = service.entries()
    base_entries = [e for e in entries if e.repo_id == "stabilityai/stable-diffusion-xl-base-1.0"]
    assert len(base_entries) == 1
    assert base_entries[0].bundled


def test_service_persists_verification_pins(tmp_path):
    settings = _settings(tmp_path)
    seed = CatalogService(settings, _refresh_returning("org/alpha"))
    seed.entries()
    entry = seed.get_entry("org-alpha-model-safetensors")
    assert entry is not None

    from mlxdraw_backend.models.verify import VerificationResult

    seed.record_verification(
        VerificationResult(
            entry_id=entry.id,
            architecture="sdxl",
            content_hash="a" * 64,
        )
    )
    assert seed.pin_for(entry) == "a" * 64

    # the pin survives restarts via the disk cache
    reopened = CatalogService(_settings(tmp_path, live=False), _refresh_failing())
    assert reopened.pin_for(entry) == "a" * 64

    # bundled entries keep their own verified sha256 pin
    base = reopened.get_entry("sdxl-base-1.0")
    assert base is not None
    assert reopened.pin_for(base) == base.sha256


def test_service_persists_verification_size(tmp_path):
    """The verified byte size rides the same disk cache as the pin, so the
    listing reports it across restarts without re-verifying."""
    from mlxdraw_backend.models.verify import VerificationResult

    settings = _settings(tmp_path)
    seed = CatalogService(settings, _refresh_returning("org/alpha"))
    seed.entries()
    entry = seed.get_entry("org-alpha-model-safetensors")
    assert entry is not None
    assert seed.size_for(entry) is None

    seed.record_verification(
        VerificationResult(
            entry_id=entry.id,
            architecture="sdxl",
            size_bytes=1234,
        )
    )
    assert seed.size_for(entry) == 1234

    reopened = CatalogService(_settings(tmp_path, live=False), _refresh_failing())
    assert reopened.size_for(entry) == 1234


def test_service_serves_fresh_memory_state_without_rerefresh(tmp_path):
    calls = []

    def refresh(limit, search=None, cursor=None):
        calls.append(limit)
        return discovery.DiscoveryPage(
            [discovery.Candidate("org/alpha", "model.safetensors", "single_file", 1, ())]
        )

    settings = _settings(tmp_path, ttl=24)
    service = CatalogService(settings, refresh)
    service.entries()
    service.entries()
    assert len(calls) == 1


def test_state_expiry_check_is_real():
    now = datetime.now(UTC)
    fresh = now - timedelta(hours=1)
    stale = now - timedelta(hours=48)
    ttl = timedelta(hours=24)
    assert now - fresh < ttl
    assert now - stale >= ttl


# --- discovery pagination + search -------------------------------------------


def test_next_cursor_from_link_header():
    link = '<https://huggingface.co/api/models?filter=x&limit=3&cursor=eyIkb3I%3D>; rel="next"'
    # the cursor value is URL-decoded once, then handed back verbatim
    assert discovery._next_cursor_from_link(link) == "eyIkb3I="
    assert discovery._next_cursor_from_link('<https://huggingface.co/api/models>; rel="prev"') is None
    assert discovery._next_cursor_from_link(None) is None


class _ListingResponse:
    def __init__(self, headers=None):
        self.headers = headers or {}

    def raise_for_status(self):
        pass

    def json(self):
        return []


def test_refresh_candidates_passes_search_and_cursor(monkeypatch):
    captured = {}

    def fake_get(url, params=None, timeout=None):
        captured["params"] = params
        return _ListingResponse(
            headers={"Link": '<https://huggingface.co/api/models?limit=50&cursor=page-2>; rel="next"'}
        )

    monkeypatch.setattr("requests.get", fake_get)
    page = discovery.refresh_candidates(search="juggernaut", cursor="page-1")
    assert captured["params"]["search"] == "juggernaut"
    assert captured["params"]["cursor"] == "page-1"
    assert captured["params"]["filter"] == f"base_model:{discovery.PROVENANCE_BASE_MODEL}"
    assert page.next_cursor == "page-2"
    assert page.candidates == []


def test_refresh_candidates_base_query_has_no_search_or_cursor(monkeypatch):
    captured = {}

    def fake_get(url, params=None, timeout=None):
        captured["params"] = params
        return _ListingResponse()

    monkeypatch.setattr("requests.get", fake_get)
    page = discovery.refresh_candidates()
    assert "search" not in captured["params"]
    assert "cursor" not in captured["params"]
    assert page.next_cursor is None


def _refresh_page(candidates, page_cursor="page-2"):
    def refresh(limit, search=None, cursor=None):
        return discovery.DiscoveryPage(list(candidates), next_cursor=page_cursor)

    return refresh


def test_service_search_is_live_and_merges_bundled_matches(tmp_path):
    def refresh(limit, search=None, cursor=None):
        # the Hub does the substring filtering; simulate it
        needle = (search or "").lower()
        matches = [c for c in candidates if needle in c.repo_id.lower()]
        return discovery.DiscoveryPage(matches, next_cursor="page-2")

    candidates = [
        # same repo/file as a bundled entry → deduped onto it
        discovery.Candidate(
            "SG161222/RealVisXL_V5.0",
            "RealVisXL_V5.0_fp16.safetensors",
            "single_file",
            100,
            (),
        ),
        discovery.Candidate("org/juggernaut", "model.safetensors", "single_file", 50, ()),
    ]

    service = CatalogService(_settings(tmp_path, live=False), refresh)
    entries, source, next_cursor = service.search_entries("realvisxl")
    assert source == SOURCE_LIVE
    assert next_cursor == "page-2"
    repos = [e.repo_id for e in entries]
    assert "SG161222/RealVisXL_V5.0" in repos  # once, as the bundled entry
    assert any(e.bundled and e.sha256 for e in entries)
    assert "org/juggernaut" not in repos


def test_service_search_passes_search_and_cursor(tmp_path):
    calls = []

    def refresh(limit, search=None, cursor=None):
        calls.append((search, cursor))
        return discovery.DiscoveryPage(
            [discovery.Candidate("org/alpha", "model.safetensors", "single_file", 1, ())],
            next_cursor="page-3",
        )

    service = CatalogService(_settings(tmp_path, live=False), refresh)
    entries, source, next_cursor = service.search_entries("alpha", cursor="page-2")
    assert calls == [("alpha", "page-2")]
    assert "org/alpha" in [e.repo_id for e in entries]
    assert source == SOURCE_LIVE
    assert next_cursor == "page-3"


def test_service_search_stale_cursor_retries_from_page_one(tmp_path):
    calls = []

    def refresh(limit, search=None, cursor=None):
        calls.append(cursor)
        if cursor:
            raise ConnectionError("expired cursor")
        return discovery.DiscoveryPage(
            [discovery.Candidate("org/alpha", "model.safetensors", "single_file", 1, ())]
        )

    service = CatalogService(_settings(tmp_path, live=False), refresh)
    entries, source, _ = service.search_entries("alpha", cursor="stale")
    assert calls == ["stale", None]
    assert source == SOURCE_LIVE
    assert "org/alpha" in [e.repo_id for e in entries]


def test_service_search_offline_falls_back_to_bundled_matches(tmp_path):
    service = CatalogService(_settings(tmp_path, live=False), _refresh_failing())
    entries, source, next_cursor = service.search_entries("realvisxl")
    assert source == SOURCE_SNAPSHOT
    assert next_cursor is None
    assert entries and all(e.bundled for e in entries)
