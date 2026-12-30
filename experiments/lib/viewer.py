"""A page that shows one picture at a time: controls choose it, held buttons swap it with the pictures it is compared to.

`Comparison` keeps a list next to the page, `compare.jsonl` for `compare.html`: one line per picture, only ever appended,
saying in the experiment's own words what the picture is. The controls follow from that list, and the page is written
again with every addition, because a local page may not read other files itself. Nothing has to be complete: a listed
picture that does not exist (yet) is left out.
"""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

Value = str | int | float
TEMPLATE = Path(__file__).with_name("viewer.html")
EXPERIMENTS = Path(__file__).resolve().parents[1]
SERVER = "http://localhost:8765"  # serves the experiments folder, @doc experiments/README.md#a-comparison-page


@dataclass
class Shot:
    """`settings` tells this picture from all others, each entry becoming a control. Settings may differ between pictures:
    a control only shows while the picture has it. `swaps` are shown while their button or key is held. `stats` appear
    next to those of the swapped pictures, `notes` (prompt, model, seed ...) below them."""

    picture: Path
    settings: Mapping[str, Value]
    swaps: Mapping[str, Path] = field(default_factory=dict)
    stats: Mapping[str, float] = field(default_factory=dict)
    notes: Mapping[str, Value] = field(default_factory=dict)


class Comparison:
    """The page at `page` and its list. Without further arguments it goes on with what the list says already.

    `dimensions` names the settings in the order of their controls and how to write their values: `{"Scene": "{}",
    "Strength": "{} %"}`. Settings it does not name follow in the order they appear. Numbers become a slider from three
    values on, everything else buttons. `defaults` gives a setting to the pictures listed without it, for a dimension that
    joins later. `start` names settings of the first picture shown.
    """

    def __init__(self, page: Path, *, title: str | None = None, dimensions: Mapping[str, str] | None = None,
                 defaults: Mapping[str, Value] | None = None, start: Mapping[str, Value] | None = None):
        self.page = page
        self.list = page.with_suffix(".jsonl")
        given = {"title": title, "dimensions": dimensions, "defaults": defaults, "start": start}
        about = {k: v if isinstance(v, str) else dict(v) for k, v in given.items() if v is not None}
        known = self._read()[0]
        changed = {k: v for k, v in about.items() if json.dumps(known.get(k)) != json.dumps(v)}  # the order counts too
        self._append([{"page": changed}] if changed else [])

    def add(self, *shots: Shot) -> int:
        """List pictures and return how many the page shows now. A picture listed again gets the new settings, swaps and
        notes; its stats are kept and added to, so they can be measured later."""
        _, known = self._read()
        lines = []
        for shot in shots:
            line = {"picture": self._relative(shot.picture), "settings": dict(shot.settings),
                    "swaps": {name: self._relative(p) for name, p in shot.swaps.items()}, "stats": dict(shot.stats), "notes": dict(shot.notes)}
            if self._merged(known.get(line["picture"]), line) != known.get(line["picture"]):
                lines.append(line)
        return self._append(lines)

    def link(self, settings: Mapping[str, Value], *, zoom: float | None = None, at: tuple[float, float] = (0.5, 0.5),
             clickable: bool = False) -> str:
        """The address that opens the page at one picture, to point somebody at it. `at` is the middle of the view as
        shares of the picture's width and height. `settings` may leave out what the picture is clear without.
        A `clickable` link needs the server of the experiments folder; without it the link is the file's, to paste."""
        shots = [line["settings"] for line in self._found()]
        fitting = [s for s in shots if all(name in s and s[name] == value for name, value in settings.items())]
        if len(fitting) != 1:
            raise ValueError(f"{len(fitting)} pictures have {dict(settings)}, a link needs exactly one")
        parts = dict(fitting[0])
        if zoom is not None:
            parts |= {"_zoom": f"{zoom:g}", "_at": f"{at[0]:g},{at[1]:g}"}
        page = self.page.resolve()
        address = f"{SERVER}/{quote(page.relative_to(EXPERIMENTS).as_posix())}" if clickable else page.as_uri()
        return f"{address}?{urlencode(parts, quote_via=quote, safe=',')}"

    def _relative(self, picture: Path) -> str:
        return Path(os.path.relpath(picture.resolve(), self.page.resolve().parent)).as_posix()

    @staticmethod
    def _merged(old: dict[str, Any] | None, new: dict[str, Any]) -> dict[str, Any]:
        return {**new, "stats": {**(old or {}).get("stats", {}), **new.get("stats", {})}}

    def _read(self) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
        """What the list says about the page, and the latest state of every picture."""
        about: dict[str, Any] = {}
        pictures: dict[str, dict[str, Any]] = {}
        text = self.list.read_text(encoding="utf-8") if self.list.exists() else ""
        for line in filter(None, text.split("\n")):
            entry = json.loads(line)
            if "page" in entry:
                about |= entry["page"]
            else:
                pictures[entry["picture"]] = self._merged(pictures.get(entry["picture"]), entry)
        return about, pictures

    def _found(self) -> list[dict[str, Any]]:
        """The listed pictures that exist, with the defaults filled in. Two that cannot be told apart raise."""
        about, pictures = self._read()
        found = [{**line, "settings": {**about.get("defaults", {}), **line["settings"]}}
                 for line in pictures.values() if (self.page.parent / line["picture"]).exists()]
        same: dict[tuple[tuple[str, Value], ...], str] = {}
        for line in found:
            key = tuple(sorted(line["settings"].items()))
            if key in same:
                raise ValueError(f"{same[key]} and {line['picture']} have the same settings {dict(key)}: name what differs")
            same[key] = line["picture"]
        return found

    def _append(self, lines: list[dict[str, Any]]) -> int:
        if lines:
            size = self.list.stat().st_size if self.list.exists() else 0
            with self.list.open("a", encoding="utf-8") as file:
                file.write("".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines))
            try:
                return self._write_page()
            except ValueError:  # a refused picture must not stay in the list
                os.truncate(self.list, size)
                raise
        return self._write_page()

    def _write_page(self) -> int:
        about, found = self._read()[0], self._found()
        if not found:
            return 0
        dimensions: dict[str, str] = about.get("dimensions", {})
        values: dict[str, list[Value]] = {name: [] for name in dimensions}
        for line in found:
            for name, value in line["settings"].items():
                if value not in values.setdefault(name, []):
                    values[name].append(value)
        controls = []
        for name, options in values.items():
            numbers = [v for v in options if not isinstance(v, str)]
            numeric = len(numbers) == len(options)
            controls.append({"name": name, "values": sorted(numbers) if numeric else options,
                             "slider": numeric and len(options) > 2, "label": dimensions.get(name, "{}")})
        there = {p for line in found for p in line["swaps"].values() if (self.page.parent / p).exists()}
        data = {
            "title": about.get("title", "Compare"), "controls": [c for c in controls if c["values"]], "start": about.get("start", {}),
            "stats": {quote(line["picture"]): line["stats"] for line in found if line["stats"]},
            "shots": [{"picture": quote(line["picture"]), "settings": line["settings"], "notes": line["notes"],
                       "swaps": {k: quote(p) for k, p in line["swaps"].items() if p in there}} for line in found],
        }
        # "<" would let a prompt end the script element
        text = json.dumps(data, ensure_ascii=False).replace("<", "\\u003c")
        written = self.page.with_suffix(".tmp")
        written.write_text(TEMPLATE.read_text(encoding="utf-8").replace("/*DATA*/null", text), encoding="utf-8")
        written.replace(self.page)  # a reload never meets half a page
        return len(found)
