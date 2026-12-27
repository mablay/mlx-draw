// e2e-selfchecks/starting-tool.spec.ts
//
// The tool a loaded document starts with: select when it has sprites, else
// empty sprite — at page load, for an opened project file and for a new one.

import { expect, test, type Page } from '@playwright/test'

/** Run one step inside the page and report the tool that is active after it. */
async function toolAfter(page: Page, step: 'nothing' | 'open' | 'new' | 'save'): Promise<string> {
  return page.evaluate(async (what) => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const { useSessionState } = (await load(
      'composables',
      'useSessionState.ts',
    )) as typeof import('@/composables/useSessionState')
    const { useDocumentStore } = (await load(
      'composables',
      'useDocumentStore.ts',
    )) as typeof import('@/composables/useDocumentStore')
    const { encodeDocument } = (await load(
      'project',
      'codec.ts',
    )) as typeof import('@/project/codec')
    const { loadProjectFile, newProject } = (await load(
      'application',
      'adoption.ts',
    )) as typeof import('@/application/adoption')
    const { loadShapes } = (await load(
      'selfchecks',
      'fixture.ts',
    )) as typeof import('@/selfchecks/fixture')
    const { saveBlob } = (await load(
      'project',
      'persistence.ts',
    )) as typeof import('@/project/persistence')
    const session = useSessionState()
    if (what === 'open' || what === 'save') {
      loadShapes()
      const blob = await encodeDocument(useDocumentStore().document.value)
      if (what === 'save') await saveBlob(blob)
      else {
        session.setActiveTool('brush')
        await loadProjectFile(new File([blob], 'shapes.webp'))
      }
    }
    if (what === 'new') {
      session.setActiveTool('brush')
      newProject()
    }
    return session.activeTool.value
  }, step)
}

test('a loaded document starts with the tool that fits it', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  expect(await toolAfter(page, 'nothing')).toBe('empty-sprite')
  expect(await toolAfter(page, 'open')).toBe('select')
  expect(await toolAfter(page, 'new')).toBe('empty-sprite')

  await toolAfter(page, 'save')
  await page.reload()
  await page.waitForSelector('.layer-stage canvas')
  await expect.poll(() => toolAfter(page, 'nothing')).toBe('select')
})
