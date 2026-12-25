"""smoke_txt2img: end-to-end txt2img render through the real JobManager path.

No HTTP: the JobManager's default runner renders with the in-flight loader,
LoRA merge, fp16-VAE, TAESD previews, and cancel wiring exactly as a job
submission would. The event timeline (progress/preview/done) is printed and
the final PNG is written to --out.

    uv run --directory backend python scripts/smoke_txt2img.py \
        [--model sdxl-base-1.0] [--steps 4] [--kind normal] [--seed 1234] \
        [--width 1024] [--height 1024] [--offset 0] [--slope 1.0] \
        [--prompt "..."] [--out out.png]

The checkpoint id resolves offline (models root or installed HF cache) —
acquisition stays on the catalog install path, never this script.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mlxdraw_backend.core.jobs import GenerationParams, JobManager
from mlxdraw_backend.core.settings import Settings
from mlxdraw_backend.models.manager import ModelManager


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="sdxl-base-1.0")
    parser.add_argument(
        "--prompt",
        default="a photorealistic portrait of a woman with freckles, "
        "soft window light",
    )
    parser.add_argument("--negative", default="")
    parser.add_argument("--lora", action="store_true", help="merge the DMD2 LoRA")
    parser.add_argument("--steps", type=int, default=4)
    parser.add_argument("--kind", default="normal", choices=["normal", "exponential"])
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--slope", type=float, default=1.0)
    parser.add_argument("--seed", type=int, default=1234)
    parser.add_argument("--width", type=int, default=1024)
    parser.add_argument("--height", type=int, default=1024)
    parser.add_argument("--out", type=Path, default=Path("smoke_txt2img.png"))
    args = parser.parse_args(argv)

    settings = Settings.from_env()
    jobs = JobManager(ModelManager(settings))
    params = GenerationParams(
        mode="generate",
        model=args.model,
        prompt=args.prompt,
        negative=args.negative,
        seed=args.seed,
        schedule_kind=args.kind,
        steps=args.steps,
        timestep_offset=args.offset,
        slope=args.slope,
        lora_asset="dmd2" if args.lora else None,
        lora_strength=1.0 if args.lora else None,
        width=args.width,
        height=args.height,
        feather=None,
        start_sigma=None,
        preview_steps=(),  # previews off; final image only
    )

    t0 = time.time()
    job = jobs.submit(params)
    print(f"[submit] job {job.id}")
    while True:
        kind, payload = job.events.get()
        if kind == "text":
            if payload["type"] == "progress":
                print(
                    f"[step {payload['step']}/{payload['total_steps']}] "
                    f"{time.time() - t0:.2f}s"
                )
            elif payload["type"] == "done":
                print(f"[done] {json.dumps(payload['token_counts'])}")
                break
            else:
                print(f"[{payload['type']}] {payload}")
                return 1
        else:
            print(f"[frame] {len(payload)} bytes (kind={payload[0]})")
    wall = time.time() - t0
    print(
        f"[timing] wall {wall:.2f}s; steps "
        f"{[round(t, 2) for t in payload.get('step_seconds', [])]}s"
    )

    kind, frame = job.events.get()
    assert kind == "bytes" and frame[0] == 1
    args.out.write_bytes(frame[1:])
    print(f"[saved] {args.out} ({len(frame) - 1} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
