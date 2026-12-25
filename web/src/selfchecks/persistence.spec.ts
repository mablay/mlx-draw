// src/selfchecks/persistence.spec.ts
//
// Dev-only self-check for the autosave persistence layer (the idb-keyval
// wrapper over IndexedDB db `mlxdraw`, store `projects`, key `current`).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It writes the real `current` key, so it snapshots any previously stored
// blob first and restores it afterwards (finally), then asserts: absent key
// → undefined, save → load round trip is byte-identical with blob type
// preserved, non-Blob input is rejected, and the prior state is restored.

import { clearSavedProject, loadBlob, openDb, saveBlob } from '@/project/persistence'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

const PAYLOAD_BYTES = Uint8Array.from({ length: 256 }, (_, i) => (i * 7 + 3) & 0xff)

function testBlob(): Blob {
  return new Blob([PAYLOAD_BYTES], { type: 'image/webp' })
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer())
}

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

async function expectThrows(fn: () => Promise<unknown> | unknown, needle: string): Promise<string> {
  try {
    await fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return message
  }
  throw new Error(`expected a throw containing "${needle}", but nothing threw`)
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

export async function runPersistenceSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  try {
    const prior = await loadBlob()

    try {
      await assert(
        'openDb() resolves (db "mlxdraw" / store "projects" created lazily)',
        async () => {
          await openDb()
        },
      )

      await assert('cleared key reads back as undefined', async () => {
        await clearSavedProject()
        expectEq(await loadBlob(), undefined, 'loadBlob after clear')
      })

      await assert('save → load round-trips byte-identically (blob type preserved)', async () => {
        const blob = testBlob()
        await saveBlob(blob)
        const loaded = await loadBlob()
        if (!loaded) throw new Error('loadBlob returned undefined right after saveBlob')
        expectEq(loaded.type, 'image/webp', 'restored blob.type')
        expectEq(
          Array.from(await bytesOf(loaded)),
          Array.from(await bytesOf(blob)),
          'restored bytes',
        )
      })

      await assert('saveBlob rejects non-Blob input', async () => {
        await expectThrows(() => saveBlob('not-a-blob' as unknown as Blob), 'Blob')
      })
    } finally {
      if (prior) await saveBlob(prior)
      else await clearSavedProject()
    }

    await assert(
      'prior state restored (present → identical bytes, absent → undefined)',
      async () => {
        if (prior) {
          const restored = await loadBlob()
          if (!restored) throw new Error('loadBlob returned undefined after restoring prior blob')
          expectEq(
            Array.from(await bytesOf(restored)),
            Array.from(await bytesOf(prior)),
            'prior bytes',
          )
        } else {
          expectEq(await loadBlob(), undefined, 'prior absence')
        }
      },
    )
  } catch (error) {
    results.push({
      name: 'persistence self-check aborted (unexpected error)',
      pass: false,
      actual: throwMessage(error),
      expected: 'no error',
    })
  }

  logResults('project-persistence', results)
  return results
}
