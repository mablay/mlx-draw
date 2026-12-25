// e2e/list-sprites.ts
//
// Authoring helper CLI for the fixture-based redraw test harness.
// Loads the app page in headless chromium, decodes a fixture in-page
// through the real project codec (same load path as a normal project), and
// prints one row per sprite — id, sprites-panel name, kind (generation
// provenance or 'source') and content dims — so a case
// author can pick the target name/id.
//
// Usage:
//   pnpm -C web test:gfx:list <fixture>
//
// <fixture> is a filename under test-gfx/fixtures/ or any path to a CDPJ
// .webp saved via ⌘S. The web dev server must be running.

import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from '@playwright/test'
import type { SpriteSummary } from '../src/testgfx/types'

const webUrl = process.env.MLXDRAW_WEB_URL ?? 'http://localhost:5173'

async function exists(candidate: string): Promise<boolean> {
  try {
    await access(candidate)
    return true
  } catch {
    return false
  }
}

/** Accept an absolute/relative path or a bare fixtures/ filename. */
async function resolveFixturePath(argument: string): Promise<string> {
  const candidates = path.isAbsolute(argument)
    ? [argument]
    : [path.resolve(argument), path.resolve('test-gfx', 'fixtures', argument)]
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  throw new Error(`fixture not found — tried:\n${candidates.map((c) => `  ${c}`).join('\n')}`)
}

function printTable(summaries: SpriteSummary[]): void {
  const idWidth = Math.max('id'.length, ...summaries.map((s) => s.id.length))
  const nameWidth = Math.max('name'.length, ...summaries.map((s) => (s.name ?? '<unnamed>').length))
  const kindWidth = Math.max('kind'.length, ...summaries.map((s) => s.kind.length))
  const dimsWidth = Math.max('dims'.length, ...summaries.map((s) => `${s.width}×${s.height}`.length))
  const pad = (value: string, width: number): string => value.padEnd(width)
  console.log(
    `${pad('id', idWidth)}  ${pad('name', nameWidth)}  ${pad('kind', kindWidth)}  ${pad('dims', dimsWidth)}`,
  )
  for (const summary of summaries) {
    console.log(
      `${pad(summary.id, idWidth)}  ${pad(summary.name ?? '<unnamed>', nameWidth)}  ${pad(
        summary.kind,
        kindWidth,
      )}  ${pad(`${summary.width}×${summary.height}`, dimsWidth)}`,
    )
  }
}

async function main(): Promise<void> {
  const argument = process.argv[2]
  if (!argument) {
    console.error('usage: pnpm -C web test:gfx:list <fixture>')
    process.exit(1)
  }

  const fixturePath = await resolveFixturePath(argument)
  const fixtureBase64 = (await readFile(fixturePath)).toString('base64')

  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(webUrl)
    const summaries = (await page.evaluate(async (fixtureBase64) => {
      // The specifier is built at runtime on purpose: the codec runs in the
      // page (Vite dev server), not in this Node-side script. `new Function`
      // keeps the import call native in the browser (transpilers running
      // this file on the Node side must not rewrite it).
      const importer = new Function('s', 'return import(s)')
      const harness = await importer('/src/testgfx/harness.ts')
      const bytes = harness.base64ToBytes(fixtureBase64)
      return harness.describeFixture(bytes.buffer as ArrayBuffer)
    }, fixtureBase64)) as SpriteSummary[]

    console.log(`${path.basename(fixturePath)} — ${summaries.length} sprite(s)`)
    if (summaries.length === 0) console.log('  (the fixture has no sprites)')
    else printTable(summaries)
  } finally {
    await browser.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
