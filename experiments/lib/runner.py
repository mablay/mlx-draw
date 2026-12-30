"""Runs every case with every variant and seed, and remembers how each picture was made.

Pictures are named and placed by `naming.py`; `runs.json` in the output folder holds the settings of each.

A finished picture is reused. When its recorded settings no longer match the script, the run stops instead of mixing old
and new pictures or overwriting results that have no backup.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import fields
from pathlib import Path
from typing import Any

import mlx.core as mx
import numpy as np
from mlxdraw_backend.imaging.pixels import pixels01_to_png
from mlxdraw_backend.pipeline.controlnet import ControlSpec

from . import REPO
from .app import App, Request, to_png
from .areas import Case
from .naming import FLAT, INPUT_SEED, picture_path

Variant = Callable[[Case, int], Request]


class SettingsChanged(RuntimeError):
    """A finished picture was made with other settings than the script asks for now."""


def _described(value: Any) -> Any:
    """A setting as JSON; arrays by their shape and a fingerprint."""
    if isinstance(value, (np.ndarray, mx.array)):
        array = np.asarray(value)
        return f"{array.dtype} {list(array.shape)} {hashlib.sha256(array.tobytes()).hexdigest()[:16]}"
    if isinstance(value, ControlSpec):
        return {f.name: _described(getattr(value, f.name)) for f in fields(value) if f.name != "net"}
    if isinstance(value, (list, tuple)):
        return [_described(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    return value


def settings_of(request: Request, model: str) -> dict[str, Any]:
    """Everything that decides the picture. The latent and the encoded prompt follow from the rest unless the script sets them."""
    known = {f.name: _described(getattr(request, f.name)) for f in fields(request)}
    return json.loads(json.dumps({"model": model, **known}))


def _commit() -> str:
    command = ["git", "-C", str(REPO), "describe", "--always", "--dirty"]
    done = subprocess.run(command, check=False, capture_output=True, text=True)
    return done.stdout.strip()


def run(
    out: Path, cases: Iterable[Case], variants: Mapping[str, Variant], seeds: Sequence[int],
    app: App | None = None, *, layout: str = FLAT, on_picture: Callable[[Path, Case, int, str], object] | None = None,
) -> None:
    """Render what is missing under `out`. The model is loaded only when something is.

    `on_picture` is called with path, case, seed and variant name of every picture as soon as it is there, finished ones
    included, for example to list it on a comparison page (`viewer.py`).
    """
    app = app or App()
    commit = _commit()
    log = out / "runs.json"
    records = json.loads(log.read_text()) if log.exists() else {}
    for case in cases:
        for name, values in (("source", case.pixels), ("mask", case.mask)):
            path = picture_path(out, case.name, INPUT_SEED, name, layout)
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists():
                path.write_bytes(to_png(values))
        for seed in seeds:  # every variant of a seed first, so a stopped run still compares
            for variant, recipe in variants.items():
                path = picture_path(out, case.name, seed, variant, layout)
                key = path.relative_to(out).as_posix()
                request = recipe(case, seed)
                settings = settings_of(request, app.model)
                if path.exists():
                    if key not in records:
                        print(f"{key}: reused, its settings were never recorded", flush=True)
                    elif records[key]["settings"] != settings:
                        old = records[key]["settings"]
                        changed = [k for k in settings if old.get(k) != settings[k]]
                        raise SettingsChanged(f"{path} was made with other settings ({', '.join(changed)}); "
                                              "use a new variant name or output folder")
                    if on_picture:
                        on_picture(path, case, seed, variant)
                    continue
                began = time.time()
                image = app.render(request)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(pixels01_to_png(image))
                seconds = round(time.time() - began, 1)
                records[key] = {"seconds": seconds, "code": commit, "settings": settings}
                log.write_text(json.dumps(records, indent=1))
                print(f"{key} {seconds}s", flush=True)
                if on_picture:
                    on_picture(path, case, seed, variant)
