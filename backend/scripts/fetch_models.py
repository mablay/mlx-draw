"""fetch_models: resolve the non-checkpoint support assets into the HF cache.

Acquisition policy: every
model the build uses is acquired through the same HF path an end user gets.
Support assets (auto, no user choice): DMD2 LoRA, TAESD preview decoder,
the SAM 2.1 small cut-out checkpoint (MLX-native, sha-pinned single file),
the LaMa object-removal model (fp32 MLX, sha-pinned single file),
CLIP-L/bigG tokenizer files, the VLM (Qwen3.5-2B 4-bit @
pinned revision), and the ASR model (Qwen3-ASR
0.6B 8-bit @ pinned revision), all into the shared HF cache —
revision-pinned `snapshot_download` with no local directory, exactly how the
runtime resolves them. SDXL checkpoints are NOT pre-fetched — the bundled
catalog's on-demand download is their path.

    uv run --directory backend --extra vlm python scripts/fetch_models.py \
        [--offline-check]

Cache hits are free (no network); `--offline-check` only reports what is
already cached and exits 1 if anything is missing.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mlxdraw_backend.models import assets
from mlxdraw_backend.models.loader import load_tokenizers


def _snapshot(repo: str, revision: str | None) -> None:
    from huggingface_hub import snapshot_download

    snapshot_download(repo_id=repo, revision=revision)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--offline-check",
        action="store_true",
        help="only report what is already cached; exit 1 when missing",
    )
    args = parser.parse_args(argv)

    failures: list[str] = []

    def fetch(name: str, spec: assets.AssetSpec) -> None:
        try:
            if args.offline_check:
                path = assets.resolve_local(spec)
                print(
                    f"[{'cached' if path else 'MISSING'}] {name}: {path if path else '-'}"
                )
                if path is None:
                    failures.append(name)
            else:
                print(f"[fetch] {name} -> {assets.ensure_asset(spec, True)}")
        except Exception as exc:  # noqa: BLE001 — report every asset failure
            print(f"[FAIL] {name}: {exc}", file=sys.stderr)
            failures.append(name)

    fetch("dmd2-lora", assets.DMD2_LORA_SPEC)
    fetch("taesd-decoder", assets.TAESD_DECODER_SPEC)
    fetch("sam2.1-small-checkpoint", assets.SAM_SPEC)
    fetch("vitmatte-small", assets.MATTING_SPEC)
    fetch("moge-3-vitg", assets.GEOMETRY_SPEC)
    for sidecar in assets.GEOMETRY_SIDECARS:
        fetch(
            f"moge-3-vitg-{sidecar}", assets.AssetSpec(assets.GEOMETRY_REPO, sidecar)
        )
    fetch("lama-fp32", assets.LAMA_SPEC)
    for name, spec in (
        (
            "clip-l-vocab",
            assets.AssetSpec(assets.CLIP_L_TOKENIZER[0], assets.CLIP_L_TOKENIZER[1][0]),
        ),
        (
            "clip-l-merges",
            assets.AssetSpec(assets.CLIP_L_TOKENIZER[0], assets.CLIP_L_TOKENIZER[1][1]),
        ),
        (
            "clip-big-vocab",
            assets.AssetSpec(
                assets.CLIP_BIG_TOKENIZER[0], assets.CLIP_BIG_TOKENIZER[1][0]
            ),
        ),
        (
            "clip-big-merges",
            assets.AssetSpec(
                assets.CLIP_BIG_TOKENIZER[0], assets.CLIP_BIG_TOKENIZER[1][1]
            ),
        ),
    ):
        fetch(name, spec)

    vlm_config = assets.cached_snapshot_path(
        assets.VLM_REPO, "config.json", assets.VLM_REVISION
    )
    if args.offline_check:
        print(f"[{'cached' if vlm_config else 'MISSING'}] vlm: {vlm_config or '-'}")
        if vlm_config is None:
            failures.append("vlm")
    else:
        try:
            _snapshot(assets.VLM_REPO, assets.VLM_REVISION)
            print(f"[fetch] vlm @ {assets.VLM_REVISION}")
        except Exception as exc:  # noqa: BLE001 — report the fetch failure
            print(f"[FAIL] vlm snapshot: {exc}", file=sys.stderr)
            failures.append("vlm-snapshot")

    asr_config = assets.cached_snapshot_path(
        assets.ASR_REPO, "config.json", assets.ASR_REVISION
    )
    if args.offline_check:
        print(
            f"[{'cached' if asr_config else 'MISSING'}] asr-qwen3-asr: "
            f"{asr_config if asr_config else '-'}"
        )
        if asr_config is None:
            failures.append("asr-snapshot")
    else:
        try:
            _snapshot(assets.ASR_REPO, assets.ASR_REVISION)
            print(f"[fetch] asr-qwen3-asr @ {assets.ASR_REVISION}")
        except Exception as exc:  # noqa: BLE001 — report the fetch failure
            print(f"[FAIL] asr snapshot: {exc}", file=sys.stderr)
            failures.append("asr-snapshot")

    if not failures:
        try:
            t1, t2 = load_tokenizers()
            probe = "a photorealistic portrait"
            n1 = len(t1.tokenize(probe))
            n2 = len(t2.tokenize(probe))
            print(
                f"[verify] tokenizers parse: {probe!r} -> {n1} CLIP-L / {n2} CLIP-bigG tokens"
            )
        except Exception as exc:  # noqa: BLE001 — tokenizer build is the gate
            print(f"[FAIL] tokenizer build: {exc}", file=sys.stderr)
            failures.append("tokenizer-build")

    if failures:
        print(
            f"fetch_models: {len(failures)} missing/failed: {', '.join(failures)}",
            file=sys.stderr,
        )
        return 1
    print("fetch_models: all support assets present")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
