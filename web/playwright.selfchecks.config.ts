// playwright.selfchecks.config.ts
//
// Playwright runner for the browser self-check fixtures (src/selfchecks).
// Chromium only and fully serial (the specs drive the real stores). No
// backend: every spec stubs the transport it touches. The runner always
// starts its own Vite dev server on a dedicated port and never reuses a
// running one: a long-lived dev server serves edited modules under a
// timestamped URL, so a spec's own dynamic import of an app-shared module
// would load a second instance with separate state. The specs execute
// inside the real app page via dynamic import.
//
// testDir is exclusive to this runner: the real-GPU harness
// (playwright.config.ts → e2e/) never picks the self-check specs up, and
// this runner never picks the graphics specs up.

import { defineConfig } from '@playwright/test'

const webUrl = process.env.MLXDRAW_WEB_URL ?? 'http://localhost:5273'
const webPort = new URL(webUrl).port || '80'

export default defineConfig({
  testDir: './e2e-selfchecks',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 2 * 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: webUrl,
  },
  webServer: {
    command: `pnpm dev --port ${webPort}`,
    url: webUrl,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
})
