# Agents

## Monorepo layout

- `web` — Vue/TypeScript SPA (pnpm workspace package).
- `backend` — uv workspace; root `pyproject.toml` declares the uv workspace and shared ruff config.

## Code Quality

TypeScript: `pnpm -C web qa` — format check, lint, typecheck, Knip, and the
browser self-check suite (`test:selfchecks`, Chromium, no backend needed).
The real-GPU graphics suite (`test:gfx`) stays a separate command requiring
the real backend. Python: `pnpm pycheck` — `ruff check .` and `pyright` over
the repository.

Both must stay green. Run `pnpm pycheck` after any Python change
(`backend/`, scripts) and `pnpm -C web qa` after any
web change, before considering the work done. The root `pnpm qa`
additionally runs the documentation check (`pnpm docs:check`), which also
validates `@doc` references in web comments — run it or `pnpm docs:check`
after changes that touch comments.

## Driving the app as an agent

A development-only, versioned bridge lets automation operate and verify the
canvas semantically (Playwright or CDP, against `pnpm dev`; never in the
production bundle, never a `window` global). Import it inside the page:

```js
const bridge = await import('/src/application/agentBridge.ts') // apiVersion 1
```

Workflow: `listActions()` → `describeAction(type, candidate?)` for the exact
JSON Schema and availability → `await dispatch(action)` (resolves only after
the work, including generation and its caption, has settled) → `snapshot()`
for state, revision, and invariant violations → `capture(spec)` for pixels
(`stage`, `document-fitted`, `sprite`, `region`) → optionally
`describeCapture(spec, question)` for a VLM description. Assert pixels with
known RGBA samples; VLM text is never proof. There is no wait method.
Details: `docs/frontend/agent-bridge.md`; fetch action schemas on demand.

## Backend

uv workspace member. Run/test/serve commands and local scripts live in
`backend/README.md`; design docs in `docs/backend/`, one concern per document.

## Documentation

Concise markdown files. Each with one purpose.

- Do not reference code files directly. Explain general features / concpets.
- Do not use shorthand references, but speak plainly and provide context.
- Reference a document from a code comment with the `@doc` marker
  (`@doc docs/ux-layout.md#layering-model`, repo-root-relative).
  `pnpm docs:check` validates these targets and rejects untagged `.md`
  mentions and legacy section shorthand in comments.
- Describe the target architecture as is, not how we got there or historic notes.
  This is also the case for code comments.
- Architectural design lives in `docs/`, organized per workspace and concern
  (e.g. `docs/backend/`, `docs/frontend/`), one concern per document, each
  ≤ 200 lines.
- `docs/` and the code describe what is true today. Contracts for
  unimplemented features do not belong there.
- Do not reference plan documents, plan decisions, or task/phase/slice/policy
  identifiers in code or docs: plans are local and temporary. Document the
  design in `docs/` instead: code may reference `docs/`, docs must be
  self-contained and never reference code files or `.local/`.

## Local folders

`.local/` (plans and discussions) and the experiments in `experiments/` are
ignored by git and may be absent. Where they exist, they **have no backup**:

- Never delete, move or overwrite them, and never run `git clean` with `-x`
  or `-X`.
- Read a file in `.local/` only when the user names it, and never as a
  description of the app: plans may be unbuilt or outdated.
- Old experiment scripts in `experiments/` are a reference for new ones, not
  code the app depends on.

## Experiments

Tracked in `experiments/` are only its README and `lib/`, the code experiments
share: the app's recipes, a runner, comparison sheets, deep zooms, project files
and films. Use it for new experiments (`experiments/README.md`). It is public,
so it holds no pictures, results or private paths, and it passes `pnpm pycheck`.
