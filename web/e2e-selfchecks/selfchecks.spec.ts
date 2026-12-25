// e2e-selfchecks/selfchecks.spec.ts
//
// Playwright runner for the browser self-check fixtures
// (src/selfchecks/*.spec.ts). The specs are not unit tests: they export
// `run*SelfCheck()` entry points that must execute inside the real app
// page, where the browser-only APIs they assert against (canvas, WebP,
// IndexedDB, createImageBitmap) and the live Vue wiring exist. Each test
// loads the app served by the Vite dev server, dynamically imports one
// spec module in the page, and calls every exported entry point; the test
// fails if any returned CheckResult reports pass: false.
//
// Discovery is automatic: every `*.spec.ts` file under src/selfchecks is
// picked up from the filesystem, and every exported `run*SelfCheck`
// function of that module is executed — adding a spec file requires no
// manifest change here.

import { readdirSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'

// Resolved from this file, so the suite runs regardless of the invocation
// cwd (`pnpm -C web test:selfchecks` runs with web/ as the working dir).
const selfcheckDir = path.resolve(import.meta.dirname, '..', 'src', 'selfchecks')

const specFiles = readdirSync(selfcheckDir)
  .filter((file) => file.endsWith('.spec.ts'))
  .sort()

/** One entry of a spec module's CheckResult — same shape in every spec file. */
interface SpecCheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

interface SpecOutcome {
  entries: string[]
  results: Array<SpecCheckResult & { entry: string }>
}

test.describe('selfchecks', () => {
  test.skip(specFiles.length === 0, 'no spec modules found under src/selfchecks/')

  for (const specFile of specFiles) {
    test(`selfcheck: ${specFile}`, async ({ page }) => {
      await page.goto('/')
      // The fixtures drive the real stores and the real stage wiring: wait
      // for the Konva stage canvas before any store mutation. Startup
      // restore no-ops here (fresh context → empty IndexedDB).
      await page.waitForSelector('.layer-stage canvas')

      const outcome = (await page.evaluate(async (file): Promise<SpecOutcome> => {
        // The specifier is built at runtime on purpose: the fixtures run
        // in the page (Vite dev server), not in the Node-side test file.
        const specifier = `/src/selfchecks/${file}`
        const module = await import(specifier)
        const entries = Object.entries(module)
          .filter(
            ([name, value]) =>
              name.startsWith('run') && name.endsWith('SelfCheck') && typeof value === 'function',
          )
          .map(([name]) => name)
        const results: Array<SpecCheckResult & { entry: string }> = []
        for (const entry of entries) {
          const run = module[entry] as () =>
            | SpecCheckResult[]
            | Promise<SpecCheckResult[]>
          for (const result of await run()) {
            results.push({ entry, ...result })
          }
        }
        return { entries, results }
      }, specFile)) as SpecOutcome

      expect(
        outcome.entries.length,
        `${specFile} exports at least one run*SelfCheck entry point`,
      ).toBeGreaterThan(0)

      const failures = outcome.results.filter((result) => !result.pass)
      const details = failures
        .map(
          (failure) =>
            `${failure.entry} → ${failure.name}\n    actual: ${failure.actual}\n    expected: ${failure.expected}`,
        )
        .join('\n  ')
      expect(
        failures,
        `every ${specFile} self-check must pass (failures: ${failures.length})\n  ${details}`,
      ).toEqual([])
    })
  }
})
