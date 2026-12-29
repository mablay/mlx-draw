# Experiments

One folder per experiment. Git ignores them all; only this page and `lib/`, the code they share, are tracked.
The experiments **have no backup**.

## Names and folders

- **Experiment:** `<YYMMDD>-<slug>`, the date being the day it started: `261228-refine-start-steps`. It never changes.
- **Picture:** `<scene>-<seed>-<variant>.png`, so pictures that differ only in a setting sort next to each other. Hyphens
  separate the three parts; inside a part use underscores (`kitchen_bottom-303-row_mean.png`).
- **Numbers** have equal length (`steps04`, `steps12`; seeds three digits), or they sort wrongly.
- **Input and mask** of a scene take seed `000` and so come first.

Each experiment has a `README.md` (question, result, best picture) and a `scripts/` folder. How the rest is organised is
up to whoever runs it: neither one folder with hundreds of pictures nor a deep tree with one file each. Different rounds
do not share a folder.

## A new experiment

A script states its idea and leaves the rest to the library:

```python
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from lib.app import refine
from lib.areas import refine_case
from lib.runner import run
from lib.sheets import results_sheet
from PIL import Image

OUT = Path(__file__).resolve().parents[1] / "01_more_steps"


def more_steps(case, seed):
    request = refine(case, seed)  # exactly what the app runs
    request.steps = 8  # the idea
    return request


picture = Image.open("/path/to/picture.png")
cases = [refine_case("face", picture, "close-up photo of a face", crop=(300, 100, 700, 500))]
variants = {"today": refine, "more_steps": more_steps}
run(OUT, cases, variants, seeds=[101])
results_sheet(OUT / "_sheet.png", OUT, cases, list(variants), seeds=[101])
```

```sh
uv run --directory backend python "$PWD/experiments/<experiment>/scripts/run.py"
```

## What the library offers

| Module | Purpose |
|---|---|
| `areas` | Turns a picture and an area into what the model sees: `refine_case`, `replace_case`, `expand_case` |
| `app` | The app's recipes (`refine`, `replace` for Replace and Expand, `generate`) and the loaded model |
| `runner` | Renders what is missing and records settings, prompt and time in `runs.json`; stops when settings changed under a finished picture |
| `naming` | Picture names, and the folder layouts to pass to `run` and `results_sheet`: `FLAT` (default), `BY_SCENE` or an own pattern |
| `sheets` | Comparison sheets with context, mask, optional zoom and the full prompt |

Sizes, schedules, masks, strips and fills come from the frontend's own code, run by Node 24, and the requests from the
backend. So "today" always means the app as it is now. It covers one picture; scenes of several sprites, Blend and
Refine's band controls are not included.

## Checks

```sh
uv run --directory backend pytest ../experiments/lib                         # seconds, no model
uv run --directory backend python ../experiments/lib/check_against_app.py    # same pixels as the app's own job
```
