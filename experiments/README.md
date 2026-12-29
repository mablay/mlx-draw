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
    return refine(case, seed, effort=8)  # what the app runs, with the idea: 8 steps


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
| `zoom` | A deep zoom: refines closer and closer frames, offers versions of a step to choose from, goes back |
| `project` | Writes pictures as sprites of a project the app opens, with prompts and seeds, and reads projects |
| `film` | Films a zoom through a project's sprites for the web, and reports size and quality |

Sizes, schedules, masks, strips and fills come from the frontend's own code, run by Node 24, and the requests from the
backend. So "today" always means the app as it is now. It covers one picture; scenes of several sprites, Blend and
Refine's band controls are not included.

## A deep zoom

```python
chain = ZoomChain(OUT, Image.open("scene.png"))
chain.add(Step(0.72, 0.66, 1.5, "photo of a harbour quay with market awnings and a crowd"))
chain.tries([Step(0.5, 0.5, 1.5, "photo of a woman in a brown coat on a quay")], seeds=[101, 202, 303])
chain.take(2)  # after a look at _tries.png
write_project(OUT / "harbour.webp", "Harbour", chain.sprites())
print(film(chain.sprites(), OUT / "zoom.mp4", poster=OUT / "poster.png"))
```

The chain stays in its folder, so every line can be a script run of its own. What keeps a zoom sharp and on target:

- **Small steps:** about 1.5x at Retain 70. Larger steps need a lower Retain and invent more.
- **Look at every result** before choosing the next frame. Refine moves, changes or drops small figures.
- **Name only what the frame already shows.** A figure named too early appears somewhere else, for example on a boat.
- **Leave haze out of the prompt;** auto-color, which is always on here, keeps it.
- **Try seeds** where a step changes the background or a face, and name eye colour before the eyes get large.

## Checks

```sh
uv run --directory backend pytest ../experiments/lib                         # seconds, no model
uv run --directory backend python ../experiments/lib/check_against_app.py    # same pixels as the app's own job
```
