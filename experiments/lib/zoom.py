"""Zoom in and Refine, again and again, as in the app: every step refines what the canvas shows inside a closer frame.

    chain = ZoomChain(OUT, Image.open("scene.png"))
    chain.add(Step(0.72, 0.66, 1.5, "photo of a harbour quay with market awnings and a crowd"))
    chain.tries([Step(0.5, 0.5, 1.5, "photo of a woman in a brown coat on a quay")], seeds=[101, 202, 303])
    # look at _tries.png, then:
    chain.take(2)

The chain is kept in the folder, so the next script goes on where the last one stopped. Pictures are never overwritten:
going back only shortens `chain.json`.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np
from mlxdraw_backend.imaging.pixels import pixels01_to_png
from PIL import Image

from .app import App, refine
from .areas import Case, refine_case, render_size
from .naming import picture_path
from .project import Box, Sprite, refine_provenance, view
from .sheets import Row, context_picture, sheet

SEED = 101


@dataclass(frozen=True)
class Step:
    """x, y: the new frame's centre as shares of the picture before (0.5, 0.5 = its middle); zoom: how much closer.
    The prompt names only what is visible in the new frame."""

    x: float
    y: float
    zoom: float
    prompt: str


class ZoomChain:
    def __init__(
        self, folder: Path, scene: Image.Image, *, size: tuple[int, int] = (1216, 832), retain: float = 70, app: App | None = None,
    ):
        if render_size(*size) != size:
            raise ValueError(f"the app would render {size} at {render_size(*size)}: use such a size")
        self.folder, self.scene, self.size, self.retain = folder, scene.convert("RGB"), size, retain
        self.app = app or App()
        folder.mkdir(parents=True, exist_ok=True)
        self.steps: list[dict[str, Any]] = self._read("chain.json")

    def _read(self, name: str) -> list[dict[str, Any]]:
        path = self.folder / name
        return json.loads(path.read_text()) if path.exists() else []

    def _write(self, name: str, records: list[dict[str, Any]]) -> None:
        (self.folder / name).write_text(json.dumps(records, indent=1))

    def _picture(self, record: dict[str, Any]) -> Image.Image:
        return Image.open(self.folder / record["file"]).convert("RGB")

    def sprites(self) -> list[Sprite]:
        """The scene and every step, for `write_project` and `film`."""
        width, height = self.scene.size
        out = [Sprite(self.scene, (0.0, 0.0, float(width), float(height)), "Scene")]
        for i, r in enumerate(self.steps, 1):
            made = refine_provenance(r["prompt"], r["seed"], r["model"], r["retain"], r["steps"])
            out.append(Sprite(self._picture(r), tuple(r["box"]), f"Zoom {i:02d}, {width / r['box'][2]:.3g}x", made))
        return out

    def _frame(self, step: Step, before: Box) -> Box:
        x, y, w, h = before
        aspect = self.size[0] / self.size[1]
        width = min(w, h * aspect) / step.zoom
        height = width / aspect
        box = (x + w * step.x - width / 2, y + h * step.y - height / 2, width, height)
        slack = width * 1e-6
        if (box[0] < -slack or box[1] < -slack
                or box[0] + width > self.scene.width + slack or box[1] + height > self.scene.height + slack):
            raise ValueError(f"{step} reaches beyond the scene: move its centre or zoom in more")
        return box

    def _case(self, step: Step, sprites: Sequence[Sprite]) -> tuple[Case, Box]:
        """What the model gets, with the picture before as its context."""
        last = sprites[-1]
        box = self._frame(step, last.box)
        case = refine_case("zoom", view(sprites, box, self.size).convert("RGB"), step.prompt)
        k = last.image.width / last.box[2]
        x, y = (box[0] - last.box[0]) * k, (box[1] - last.box[1]) * k
        case.source, case.crop = last.image, (x, y, x + box[2] * k, y + box[3] * k)
        return case, box

    def _render(self, step: Step, case: Case, box: Box, seed: int) -> dict[str, Any]:
        request = refine(case, seed, retain=self.retain, auto_color=True)
        scene = f"step{len(self.steps) + 1:02d}"
        number = len(list((self.folder / "pictures").glob(f"{scene}-*.png"))) + 1
        path = picture_path(self.folder / "pictures", scene, seed, f"take{number:02d}")
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(pixels01_to_png(self.app.render(request)))
        return {**asdict(step), "seed": seed, "box": box, "retain": self.retain, "steps": request.steps, "model": self.app.model,
                "file": path.relative_to(self.folder).as_posix()}

    def _row(self, case: Case, pictures: dict[str, Image.Image], label: str) -> Row:
        before = Image.fromarray((case.pixels * 255 + 0.5).astype(np.uint8))
        return Row({"before": before, **pictures}, case.prompt, context_picture(case), label)

    def _label(self, box: Box, number: int) -> str:
        return f"Step {number}, {self.scene.width / box[2]:.3g}x, retain {self.retain:g}."

    def add(self, *steps: Step, seed: int = SEED) -> None:
        """Render the steps one after the other and keep them; `_added.png` shows them."""
        rows = []
        for step in steps:
            case, box = self._case(step, self.sprites())
            record = self._render(step, case, box, seed)
            self.steps.append(record)
            self._write("chain.json", self.steps)
            rows.append(self._row(case, {f"after, seed {seed}": self._picture(record)}, self._label(box, len(self.steps))))
        sheet(self.folder / "_added.png", rows, column=720)

    def tries(self, steps: Sequence[Step], seeds: Sequence[int] = (101, 202)) -> None:
        """Versions of the next step to choose from, numbered on `_tries.png`; `take` keeps one."""
        sprites, found, rows = self.sprites(), [], []
        for step in steps:
            case, box = self._case(step, sprites)
            pictures = {}
            for seed in seeds:
                found.append({**self._render(step, case, box, seed), "after": len(self.steps)})
                pictures[f"{len(found)}: seed {seed}"] = self._picture(found[-1])
            rows.append(self._row(case, pictures, self._label(box, len(self.steps) + 1)))
        self._write("tries.json", found)
        sheet(self.folder / "_tries.png", rows, column=720)

    def take(self, number: int) -> None:
        """Keep version `number` of the last `tries`."""
        found = self._read("tries.json")
        if not 1 <= number <= len(found):
            raise ValueError(f"there are {len(found)} tries, not number {number}")
        record = found[number - 1]
        if record.pop("after") != len(self.steps):
            raise ValueError("the chain has changed since these tries")
        self.steps.append(record)
        self._write("chain.json", self.steps)

    def back_to(self, count: int) -> None:
        """Keep the first `count` steps; the pictures of the others stay in the folder."""
        if not 0 <= count <= len(self.steps):
            raise ValueError(f"the chain has {len(self.steps)} steps")
        self.steps = self.steps[:count]
        self._write("chain.json", self.steps)
