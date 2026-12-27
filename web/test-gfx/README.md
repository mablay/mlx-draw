# Test graphics harness

Fixture-based regression harness for the redraw workflow. A problematic
scene is constructed manually in the app and saved (⌘S) as a `.webp`
project file into `fixtures/`; a test case drives a real generation through
the running app and backend using the app's own code paths. Each run writes
an artifact folder (grid PNG, individual images, manifest); pass/fail is
visual only — a case passes when the job completes without error.

The operational guide — asset kinds, execution model, authoring a case, and
debugging failures — lives in `docs/gfx-test-harness.md`.

## Running

The tests use Playwright's own Chromium. Install it once per computer, and
again when an update of Playwright asks for it:

    pnpm -C web exec playwright install chromium

Both servers must be up first: the web dev server (`pnpm dev`) and the
backend (`pnpm serve`). URLs default to `http://localhost:5173` and
`http://127.0.0.1:8788`; override with `MLXDRAW_WEB_URL` /
`MLXDRAW_BACKEND_URL`.

    pnpm -C web test:gfx             # run all registered cases, serially
    pnpm -C web test:gfx -g name     # run only the cases matching "name"

## Artifacts

`artifacts/<case>/<timestamp>/` (gitignored; fixtures are committed):
`grid.png`, the individual images, and `manifest.json` with the invocation
exactly as POSTed to the backend.

The same configuration also runs the agent VLM quality gate; its raw
artifacts land under `artifacts/agent-vlm-quality/<timestamp>/` and its
reviewed, never auto-updated baseline lives in `baselines/`. See
`docs/gfx-test-harness.md`.
