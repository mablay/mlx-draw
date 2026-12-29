"""Calls the frontend's own code (`app_areas.mjs`), so sizes, schedules, masks and fills are the app's, not a copy."""

from __future__ import annotations

import json
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import numpy as np

SCRIPT = Path(__file__).with_name("app_areas.mjs")


def call(command: str, **request: Any) -> dict[str, Any]:
    """Run one command of the script; needs Node 24 and the installed web packages."""
    done = subprocess.run(
        ["node", "--experimental-transform-types", "--disable-warning=ExperimentalWarning", str(SCRIPT)],
        input=json.dumps({"command": command, **request}),
        capture_output=True,
        text=True,
        check=False,  # the script's own message is raised below
    )
    if done.returncode:
        raise RuntimeError(f"the app's code failed on {command!r}:\n{done.stderr.strip()}")
    return json.loads(done.stdout)


class Files:
    """Raw arrays exchanged with the script, in a folder that is removed afterwards."""

    def __init__(self, folder: Path):
        self.folder = folder

    def write(self, name: str, values: np.ndarray) -> str:
        path = self.folder / name
        path.write_bytes(np.ascontiguousarray(values).tobytes())
        return str(path)

    def path(self, name: str) -> str:
        return str(self.folder / name)

    def read(self, name: str, dtype: Any, shape: tuple[int, ...]) -> np.ndarray:
        return np.frombuffer((self.folder / name).read_bytes(), dtype).reshape(shape).copy()


@contextmanager
def files() -> Iterator[Files]:
    with tempfile.TemporaryDirectory() as folder:
        yield Files(Path(folder))
