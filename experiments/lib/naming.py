"""Picture names: `<scene>-<seed>-<variant>.png`, so pictures that differ only in a setting sort next to each other.

The folders are the experiment's choice, given as a layout: `FLAT` for a few dozen pictures, `BY_SCENE` for hundreds, or
any other pattern with the three parts. The input and mask of a scene have seed 000, which sorts them first.
"""

from __future__ import annotations

from pathlib import Path

FLAT = "{scene}-{seed}-{variant}"
BY_SCENE = "{scene}/{scene}-{seed}-{variant}"
INPUT_SEED = 0


def picture_path(out: Path, scene: str, seed: int, variant: str, layout: str = FLAT) -> Path:
    for part in (scene, variant):
        if not part or "-" in part or "/" in part:
            raise ValueError(f"{part!r}: hyphens separate the parts of a name, use underscores inside one")
    name = layout.rsplit("/", 1)[-1]
    if not all(field in name for field in ("{scene}", "{seed}", "{variant}")):
        raise ValueError(f"the file name in layout {layout!r} needs scene, seed and variant")
    return out / f"{layout.format(scene=scene, seed=f'{seed:03d}', variant=variant)}.png"
