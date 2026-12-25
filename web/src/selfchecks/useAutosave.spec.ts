// src/selfchecks/useAutosave.spec.ts
//
// Dev-only self-check for the autosave loop.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It mutates the real document store and writes the real `current` IDB key.
// Its own autosave runs in a throwaway effect scope (stopped before the
// restores, so cleanup mutations don't re-trigger it); the App.vue-wired
// autosave stays active throughout, so the final check exercises exactly
// that production wiring and the spec leaves `current` holding the true
// current state — no wipe. Asserts: 1.5 s idle debounce persists (and
// decodes back), rapid mutations coalesce into the final state, pagehide
// flushes the pending write, visibilitychange(hidden) flushes too, and the
// App-wired autosave persists the restored state on its own.

import { effectScope } from 'vue'
import { useAutosave } from '@/composables/useAutosave'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { decode } from '@/project/codec'
import { loadBlob } from '@/project/persistence'
import type { DecodedProject } from '@/project/codec'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

const IDLE_WINDOW_MS = 1500
const SETTLE_MS = IDLE_WINDOW_MS + 600
const PROBE_INTERVAL_MS = 100
const PROBE_TIMEOUT_MS = 8000

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Poll until `probe` yields a non-null value, then return it. */
async function waitFor<T>(
  probe: () => Promise<T | null | undefined>,
  label: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== null && value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(PROBE_INTERVAL_MS)
  }
}

/** Load the saved blob and decode it, or null while nothing is saved. */
async function decodeSaved(): Promise<DecodedProject | null> {
  const blob = await loadBlob()
  if (!blob) return null
  return decode(await blob.arrayBuffer())
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: throwMessage(error),
        expected: 'pass',
      })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}

export async function runAutosaveSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()

  const originalName = doc.document.value.name
  const firstSprite = doc.document.value.sprites[0]
  const originalOpacity = firstSprite?.opacity
  const firstId = firstSprite?.id

  const scope = effectScope()
  scope.run(() => useAutosave())

  try {
    await assert('1.5 s idle debounce persists and decodes back', async () => {
      if (!firstId) throw new Error('fixture document has no sprites')
      doc.setOpacity(firstId, 0.42)
      await sleep(SETTLE_MS)
      const decoded = await waitFor(decodeSaved, 'debounced save')
      expectEq(decoded.meta.name, originalName, 'meta.name')
      expectEq(decoded.meta.sprites[0]?.opacity, 0.42, 'saved opacity via store mutator')
    })

    await assert('rapid mutations coalesce into the final state', async () => {
      doc.document.value.name = 'autosave-a'
      doc.document.value.name = 'autosave-b'
      doc.document.value.name = 'autosave-final'
      const decoded = await waitFor(async () => {
        const saved = await decodeSaved()
        return saved?.meta.name === 'autosave-final' ? saved : null
      }, 'coalesced final save')
      expectEq(decoded.meta.name, 'autosave-final', 'coalesced name')
    })

    await assert('pagehide flushes the pending write immediately', async () => {
      doc.document.value.name = 'autosave-pagehide'
      window.dispatchEvent(new Event('pagehide'))
      const decoded = await waitFor(async () => {
        const saved = await decodeSaved()
        return saved?.meta.name === 'autosave-pagehide' ? saved : null
      }, 'pagehide flush')
      expectEq(decoded.meta.name, 'autosave-pagehide', 'flushed name')
    })

    await assert('visibilitychange(hidden) flushes too', async () => {
      doc.document.value.name = 'autosave-hidden'
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      })
      try {
        document.dispatchEvent(new Event('visibilitychange'))
      } finally {
        delete (document as unknown as Record<string, unknown>).visibilityState
      }
      const decoded = await waitFor(async () => {
        const saved = await decodeSaved()
        return saved?.meta.name === 'autosave-hidden' ? saved : null
      }, 'hidden flush')
      expectEq(decoded.meta.name, 'autosave-hidden', 'flushed name')
    })
  } finally {
    scope.stop()
  }

  await assert('App-wired autosave persists the restored state on its own', async () => {
    doc.document.value.name = originalName
    if (firstId && originalOpacity !== undefined) doc.setOpacity(firstId, originalOpacity)
    const decoded = await waitFor(async () => {
      const saved = await decodeSaved()
      return saved?.meta.name === originalName ? saved : null
    }, 'App autosave save')
    expectEq(decoded.meta.name, originalName, 'restored name')
    if (originalOpacity !== undefined) {
      expectEq(decoded.meta.sprites[0]?.opacity, originalOpacity, 'restored opacity')
    }
  })

  logResults('use-autosave', results)
  return results
}
