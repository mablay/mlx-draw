// playwright.config.ts
//
// Fixture-based redraw/inpaint test harness (web/test-gfx). Chromium only,
// fully serial (workers: 1 — the backend is single-flight), long per-test
// timeouts (a case runs a full GPU generation). Both the web dev server and
// the backend are assumed to be running (pnpm dev / pnpm serve); URLs are
// overridable via MLXDRAW_WEB_URL / MLXDRAW_BACKEND_URL.

import { defineConfig } from '@playwright/test'

const webUrl = process.env.MLXDRAW_WEB_URL ?? 'http://localhost:5173'

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 15 * 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: webUrl,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
})
