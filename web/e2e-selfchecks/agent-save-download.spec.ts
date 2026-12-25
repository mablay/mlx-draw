// e2e-selfchecks/agent-save-download.spec.ts
//
// Conventional Playwright spec for the bridge's `project-save` completion
// semantics: the dispatch resolves after the IndexedDB store write and the
// browser download initiation — verified with the Playwright download
// event (a real browser-side artifact, not an in-page stub) plus an
// IndexedDB read-back of the saved blob. Success means exactly that pair;
// whether the OS-level download finished is not observable here. No
// autosave wait: autosave may also persist concurrently, which only
// reinforces the store-write assertion.
//
// The prior IndexedDB `current` blob (if any) is snapshotted in-page and
// restored after the check.

import { expect, test } from '@playwright/test'

test.describe('agent bridge save', () => {
  test('project-save persists to IndexedDB and initiates the browser download', async ({
    page,
  }) => {
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    // Snapshot the previously saved project (fresh context: usually absent)
    // so the check restores it afterwards.
    const prior = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const persistence = (await import(
        specifier('project', 'persistence.ts')
      )) as typeof import('@/project/persistence')
      const blob = await persistence.loadBlob()
      return blob ? { bytes: Array.from(new Uint8Array(await blob.arrayBuffer())), type: blob.type } : null
    })

    const downloadPromise = page.waitForEvent('download')
    const save = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const revisionBefore = journal.documentRevision()
      const result = await bridge.dispatch({ type: 'project-save' })
      return {
        status: result.status,
        revision: result.revision,
        revisionBefore,
        documentName: (
          (await import(specifier('composables', 'useDocumentStore.ts'))) as typeof import('@/composables/useDocumentStore')
        ).useDocumentStore().document.value.name,
      }
    })
    const download = await downloadPromise

    expect(save.status, 'the save dispatch applied').toBe('applied')
    expect(save.revision, 'project-save never advances the document revision').toBe(
      save.revisionBefore,
    )
    expect(
      download.suggestedFilename(),
      'the download is the project blob under the document name',
    ).toBe(`${save.documentName}.webp`)

    // IndexedDB read-back: the store write really happened.
    const stored = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const persistence = (await import(
        specifier('project', 'persistence.ts')
      )) as typeof import('@/project/persistence')
      const blob = await persistence.loadBlob()
      return blob ? { byteLength: (await blob.arrayBuffer()).byteLength, type: blob.type } : null
    })
    expect(stored, 'the saved project blob is in IndexedDB').not.toBeNull()
    expect(stored?.byteLength ?? 0, 'the stored blob carries real bytes').toBeGreaterThan(0)
    expect(stored?.type, 'the stored blob keeps the project-file media type').toBe('image/webp')

    // Restore the prior state (present → identical bytes, absent → cleared).
    await page.evaluate(async (prior) => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const persistence = (await import(
        specifier('project', 'persistence.ts')
      )) as typeof import('@/project/persistence')
      if (prior) {
        await persistence.saveBlob(
          new Blob([new Uint8Array(prior.bytes)], { type: prior.type }),
        )
      } else {
        await persistence.clearSavedProject()
      }
    }, prior)
    const restored = await page.evaluate(async () => {
      const persistence = (await import(
        ['/src', 'project', 'persistence.ts'].join('/')
      )) as typeof import('@/project/persistence')
      const blob = await persistence.loadBlob()
      return blob ? { byteLength: (await blob.arrayBuffer()).byteLength, type: blob.type } : null
    })
    expect(restored?.byteLength ?? 0).toBe(prior?.bytes.length ?? 0)
    expect(restored?.type ?? null).toBe(prior?.type ?? null)
  })
})
