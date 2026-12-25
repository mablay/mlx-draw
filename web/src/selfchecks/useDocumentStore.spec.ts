// src/selfchecks/useDocumentStore.spec.ts
//
// Dev-only self-check for `replaceDocument` (the whole-document
// swap shared by startup restore and "Upload project").
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It swaps the real document, so it captures the current Document reference
// first and restores it by identity afterwards (mutators then operate on the
// original again). Asserts: the swap is visible through the `document`
// computed (identity + settings + sprites), store mutators bind to the
// swapped doc, the App-wired autosave persists the replaced document (the
// deep-watch trigger), and the restore returns the exact prior document.

import { useDocumentStore } from '@/composables/useDocumentStore'
import { decode } from '@/project/codec'
import { loadBlob } from '@/project/persistence'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import { type CanvasSprite, type Document, type DocumentId, type SpriteId } from '@/types/canvas'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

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

async function decodeSavedName(): Promise<string | null> {
  const blob = await loadBlob()
  if (!blob) return null
  try {
    return (await decode(await blob.arrayBuffer())).meta.name
  } catch {
    // A corrupt stored value (e.g. startup-restore corruption fixtures) is
    // not a satisfied probe — keep polling until a valid save lands.
    return null
  }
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

function buildFixtureDoc(name: string): Document {
  const triplet = createCanvasSpriteTriplet(16, 16)
  const sprite: CanvasSprite = {
    id: 'replace-fixture-sprite' as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
  return {
    id: 'doc-replace-fixture' as DocumentId,
    name,
    sprites: [sprite],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: false,
      canvasWidth: 800,
      canvasHeight: 600,
    },
  }
}

export async function runReplaceDocumentSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()

  const original = doc.document.value
  const fixtureName = `replace-fixture-${Date.now()}`

  try {
    await assert('replaceDocument swaps the document seen by the computed', () => {
      doc.replaceDocument(buildFixtureDoc(fixtureName))
      const swapped = doc.document.value
      if (swapped === original) throw new Error('document reference did not change')
      expectEq(swapped.name, fixtureName, 'swapped name')
      expectEq(swapped.canvasSettings.canvasWidth, 800, 'swapped canvasSettings')
      expectEq(swapped.sprites.length, 1, 'swapped sprites')
      expectEq(doc.canvasSettings.value.canvasWidth, 800, 'canvasSettings computed follows swap')
    })

    await assert('store mutators bind to the swapped document', () => {
      doc.setOpacity('replace-fixture-sprite' as SpriteId, 0.33)
      expectEq(doc.document.value.sprites[0]?.opacity, 0.33, 'opacity on swapped doc')
    })

    await assert('App-wired autosave persists the replaced document', async () => {
      // Filter on the fixture name: a stale blob from an earlier session
      // must not satisfy the probe before the swap-triggered save lands.
      const savedName = await waitFor(async () => {
        const name = await decodeSavedName()
        return name === fixtureName ? name : null
      }, 'autosave of replaced doc')
      expectEq(savedName, fixtureName, 'saved meta.name')
    })
  } finally {
    doc.replaceDocument(original)
  }

  await assert('restore returns the exact prior document', () => {
    const restored = doc.document.value
    if (restored !== original) throw new Error('restored document is not the original reference')
    expectEq(restored.name, original.name, 'restored name')
    expectEq(restored.sprites.length, original.sprites.length, 'restored sprites')
    expectEq(
      restored.canvasSettings.canvasWidth,
      original.canvasSettings.canvasWidth,
      'restored settings',
    )
  })

  logResults('use-document-store', results)
  return results
}
