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
| `viewer` | A page that shows one picture at a time: controls choose it, held buttons swap it with the source or today's app |
| `zoom` | A deep zoom: refines closer and closer frames, offers versions of a step to choose from, goes back |
| `project` | Writes pictures as sprites of a project the app opens, with prompts and seeds, and reads projects |
| `film` | Films a zoom through a project's sprites for the web, and reports size and quality |

Sizes, schedules, masks, strips and fills come from the frontend's own code, run by Node 24, and the requests from the
backend. So "today" always means the app as it is now. It covers one picture; scenes of several sprites, Blend and
Refine's band controls are not included.

## Naming settings

State every setting that differs from the app's default, each under its own name, on sheets, pages and in notes. For
Refine that is always both "Retain 0 %" and "ControlNet 4 / 4" (`end_at` in steps, the app's Layout
guide): the start and the ControlNet are two values, and one name for both hides which of them caused a difference.

## A comparison page

Sheets give an overview; a page is better for judging, because small differences only show when pictures swap in place.
Offer one whenever an experiment has more than a handful of pictures, and ask for no extra renders for its sake.

```python
# the experiment's dimensions, in the order of their controls
compare = Comparison(ROOT / "compare.html", title="More steps", dimensions={"Scene": "{}", "Method": "{}", "Steps": "{}", "Seed": "{}"})
METHODS = {"today": {"Method": "Today's app"}, "steps08": {"Method": "More steps", "Steps": 8}, "steps12": {"Method": "More steps", "Steps": 12}}


def listed(path, case, seed, variant):
    compare.add(Shot(
        path, {"Scene": case.name, **METHODS[variant], "Seed": seed},           # each becomes a control
        swaps={"Source": picture_path(OUT, case.name, 0, "source"), "Today's app": picture_path(OUT, case.name, seed, "today")},
        notes={"Prompt": case.prompt},
    ))


run(OUT, cases, variants, seeds=[101], on_picture=listed)
```

Every picture is a line in `compare.jsonl`, and the page grows with it, also while the script runs: just reload. The list
takes any picture, wherever it is and whatever its name, described in plain words. Methods may have settings of their own
(here `Steps`), any setting may be a dimension (a seed, a step, a model, a round), and `swaps`, `stats` and `notes` are
all optional. Add a picture again to correct it or to add stats measured later; name a dimension that joins later in
`dimensions`, with its value for the older pictures in `defaults`.

**A link is the recommended way to refer to a picture or a combination of settings**, in a chat as in an experiment's
README, rather than a file name or a list of settings. It opens the page at exactly that picture and spot, with the
source and today's app one key away. `link` refuses settings that do not lead to exactly one picture, so no link is dead:

```python
print(compare.link({"Scene": "face", "Steps": 8, "Seed": 101}, zoom=2, at=(0.4, 0.3), clickable=True))
```

- **To click on, in a chat:** `clickable=True`, written into the reply as a Markdown link. Chats tend to refuse links to
  files, so these go through one server for all experiments, always at the same address.
- **To keep, in a README:** without `clickable`. The link is a `file://` address to paste into a browser and needs nothing.

The server belongs to the person at the computer, who starts it once with the workspace and leaves it running. It answers
only this computer.

```sh
pnpm experiments
```

Agents do not start it. They check with `curl -sI localhost:8765/lib/viewer.html`; without an answer they give the
`file://` address and mention the command.

The address follows every click, so a reader can send back what they see.

What makes such a page useful, also when an experiment needs one of its own (films, several pictures at once):

- **One large picture**, never a grid, with zoom and position kept while everything else changes.
- **Swap only while held**, by button and by key, so that the eye stays on the same spot. Besides the source, always
  offer what the app does today with otherwise equal settings.
- **Every click shows a picture.** Gaps lead to the closest one, and the page says what else changed.
- **Say what is shown:** settings on the picture; prompt, seed, model, numbers and file name beside it.
- **Judge by eye first.** Numbers only support that, and the words on the controls should not name a favourite.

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
