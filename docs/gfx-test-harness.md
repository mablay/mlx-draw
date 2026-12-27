# Gfx regression test harness (agent guide)

How the fixture-based redraw regression harness works: how test cases link
to assets in the repository, how to run them, how to author a new one, and
how to debug a failure. This document is the operational owner for the
harness; `web/test-gfx/README.md` is a short companion pointing here.

## Purpose

Regression protection for the redraw workflow. A problematic scene is built
once by hand in the web app and saved as a project file (fixture). A test
case names that fixture and one of its sprites, and replays a real
generation through the running app and backend — the same load,
extract-derivation and submit paths a user's click would take. Each run
produces an artifact folder whose grid image is compared by eye across runs.
A case passes when the job completes without error; quality judgement is
always human, based on the grid.

## The three asset kinds

**Fixtures** — `web/test-gfx/fixtures/*.webp`, committed. Real project files
saved from the app (⌘S). They contain the problematic scene: sprites, their
rasters, transforms and masks.

**Cases** — TypeScript modules in the app source, committed, registered in
the cases index. Each declares:

- `name` — unique identifier; doubles as the artifact folder name and the
  run filter (`-g name`).
- `fixture` — filename (no path) inside the fixtures directory.
- `variant` — optional redraw variant: `refine` (the default), `replace`,
  `blend` or `expand`.
- `expand` — Expand only, required there: the frame's extension per side
  in the target's pixels, negative to crop.
- `op` — `redraw`.
- `target` — the sprite to operate on, addressed by sprites-panel `name`
  (must be unique inside the fixture) or internal `id`. If both are given
  they must resolve to the same sprite.
- `params` — the generation invocation: prompt, `seed` with `seedMode:
  'fixed'` (pinning is enforced — unpinned runs are not comparable),
  model id, and optionally `paddingPercent` / `retainPercent` / `effort`.

Cases are pure data. Everything else (decoding, extract derivation, job
submission, completion detection) is the shared harness.

**Artifacts** — `web/test-gfx/artifacts/<case>/<timestamp>/`, gitignored,
one folder per run: `grid.png` (before/after grid — the eyeball deliverable),
the individual images (`before-base.png`, `after-base.png`, `extract.png`,
`result-target.png`), and `manifest.json` with the case, target id/name,
job id, the exact parameters as POSTed, resolved seed, dims, timing and
completion status. Old run folders are never overwritten; compare across
timestamps.

## Running

Both servers must be up: web dev server (`pnpm dev`) and backend
(`pnpm serve`). Default URLs are `http://localhost:5173` and
`http://127.0.0.1:8788`, overridable with `MLXDRAW_WEB_URL` /
`MLXDRAW_BACKEND_URL`. On a remote or non-default setup the Playwright
setting and the Vite dev server setting must match: the app in the browser
talks to the backend at the Vite-configured port (`VITE_BACKEND_PORT`,
default 8788), while the runner's preflight checks use
`MLXDRAW_BACKEND_URL` — point both at the same server or the checks fail
against the wrong one.

    pnpm -C web test:gfx           # the whole configuration, strictly serial
    pnpm -C web test:gfx -g name   # only the tests whose name contains "name"

Cases always run one at a time (the backend is single-flight) with a long
per-test timeout matching worst-case GPU generation time. With no cases
registered the suite passes trivially; two preflight tests verify both
servers and fail fast with a start-it message otherwise.

The authoring helper prints every sprite in a fixture — id, sprites-panel
name, kind (generation provenance or "source") and pixel dims:

    pnpm -C web test:gfx:list <fixture>

The fixture argument is a bare fixtures/ filename or any path. It needs only
the web dev server (no backend), which makes it useful before any case
exists.

## What the run does (execution model)

The Playwright spec loads the app page in headless chromium and, inside that
page, invokes the in-page runner with the case definition and the fixture
bytes (base64). Everything then happens inside the real app: the fixture is
decoded through the project codec and swapped in via the normal project-load
path, the wire extract is re-derived with the exact function and PNG
encoder the store uses at submit, and the job goes through the real submit
function to the real backend (multipart POST, WebSocket stream, toasts).
A case may name a redraw variant ([redraw modes](frontend/redraw-modes.md));
left out, it is Refine. For Replace and Blend the runner also derives the
crop and the change mask exactly as the submission does; for Expand, the
render plan, the filled extract and the hole. SFW mode is off
for the run and restored afterwards: the suite tests rendering, and the
detector flags ordinary portrait crops at random. A job SFW mode still
blocks is reported as blocked, with the notice's message.

Completion is detected from the app's own state, not the network: the job
ends when the in-flight-job marker clears, paired with a recency-windowed
error-toast check to tell failure from success. Success additionally
requires the result sprite to be idle at the extract's dimensions (for
Expand, the kept window's). On
failure or timeout the run still completes and writes artifacts with
`completion: 'failed' | 'timeout'` and the error message in the manifest.

An interception sits on the POST /jobs request: it captures the multipart
parameters string, the extract and mask blobs and the returned job id, then
lets the request through. The captured extract is byte-compared against the
harness-derived file — any mismatch fails the test, because the derivation
must stay identical to what the app sends in real use. A Refine mask, sent
when the change mask is not the plain rect, must have the extract's size.

Replace, Blend and Expand add a pixel contract (Expand's measured over the
kept window):

- the uploaded mask is byte-identical to the harness-derived `mask.png`,
  and the parameters carry the replace variant;
- where the change mask is 0, the result equals the extract (at most 2 per
  channel);
- where it is fully set, the picture was drawn anew (a mean difference of
  at least 8 per channel); not for Expand, whose smooth fill a plain
  continuation may match closely. Instead ([Expand](frontend/expand.md)),
  under 5 % of the new area is near black (brightest channel at most 24)
  and the result is opaque over every pixel wholly inside the frame.

The measured numbers are in the manifest's `contract` and `expand`.

Result-sprite resolution: redraw creates a new stacked sprite above the
source. The manifest records the resolved result id.

## Authoring a case

1. Reproduce the problematic scene in the app. Save (⌘S) and move the file
   into the fixtures directory.
2. `pnpm -C web test:gfx:list <fixture>` and pick the target name/id.
3. Write a case module in the cases directory with a pinned seed and the
   parameters that reproduce the behavior under test; register it in the
   cases index.
4. `pnpm -C web test:gfx -g <name>`, then inspect `grid.png`. The filter
   goes straight after the script name: with a `--` in between it is
   ignored and the whole configuration runs, the VLM quality gate
   included.
5. Iterate on app code and re-run; compare grids across timestamped folders.
   Same case + pinned seed = comparable images.

Keep one behavior per case; a case replays a single op on a single sprite.
Fixtures may serve several cases against the same scene.

## Debugging

- **Case errors at startup** (bad fixture, unresolvable target): the thrown
  error lists every sprite in the fixture — id, name, kind, dims. Re-run
  `test:gfx:list`, fix the case's target or the fixture.
- **Seed pinning rejection**: the params must set `seedMode: 'fixed'`.
- **`completion: 'failed'` + error in manifest**: the backend rejected the
  job or the stream failed. The manifest's `paramsPosted` is the exact
  payload — check model id against an installed model, schedule fields
  against the fixed schedule ([generation](backend/generation.md)).
- **`completion: 'timeout'`**: the job never finished within the generous
  window (worst-case GPU time). Check the backend health endpoint
  (`active_job`) — a stuck job there blocks every subsequent case.
- **Byte-compare failure**: the harness-derived extract no longer matches
  what was sent over the wire — the derivation path changed; this is exactly
  the regression the check exists for.
- **Grid looks wrong but test passed**: a visual regression — the finding,
  not a harness bug; every grid cell is rendered from the real document.

Cases with different params (seed, start step) are separate baselines —
only re-runs of the same case compare.

## Agent VLM quality gate

The same real-backend configuration also runs the quality gate that decides
whether the agent bridge's VLM description may be trusted (see
[agent bridge](frontend/agent-bridge.md)). It needs the real backend with
the VLM assets installed and runs after the redraw cases.

- **Closed-label probes** — 21 fixed probes over fitted-document, sprite,
  and region captures of constructed scenes (colors, counts, relative
  position and size, occlusion, crops). Each is asked in two full passes;
  every answer must contain exactly one label from its closed set, equal
  the label known by construction, and match the other pass. Ambiguous or
  multiple labels fail.
- **Open-ended scenes** — six scenes with required facts and prohibited
  hallucinations. Answers are screened automatically, then reviewed by a
  person for material false statements.
- **Reviewed baseline** — a committed baseline records the reviewed
  answers, questions, model and revision, capture and VLM-input hashes,
  backend version, and platform. The run never writes it. Any change in
  answers, model, revision, or prompts fails the run until a person
  re-reviews the proposed candidate and copies it over.
- **Artifacts** — each run writes raw timestamped artifacts (report,
  candidate baseline, VLM-input images) beside the other graphics
  artifacts.

VLM text never replaces exact raster assertions; the gate only decides
whether describing is trustworthy enough to expose.
