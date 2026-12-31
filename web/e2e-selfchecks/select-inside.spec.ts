// e2e-selfchecks/select-inside.spec.ts
//
// Real cmd+clicks on the canvas: the clicked sprite and every sprite fully
// inside it are selected, added with shift, removed with alt, and moved
// together by a drag. All sprites are empty ones.

import { expect, test, type Page } from '@playwright/test'

/** The names (by creation order) of the selected sprites, and all x positions. */
async function read(page: Page): Promise<{ selected: string[]; x: number[] }> {
  return page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const { useDocumentStore } = (await load(
      'composables',
      'useDocumentStore.ts',
    )) as typeof import('@/composables/useDocumentStore')
    const { useSessionState } = (await load(
      'composables',
      'useSessionState.ts',
    )) as typeof import('@/composables/useSessionState')
    const names = ['frame', 'inner', 'crossing', 'apart']
    const sprites = useDocumentStore().sprites.value
    const selection = useSessionState().selectedSpriteIds.value
    return {
      selected: names.filter((_, i) => selection.has(sprites[i]!.id)),
      x: sprites.map((sprite) => Math.round(sprite.transform.x)),
    }
  })
}

async function click(page: Page, x: number, y: number, keys: string[]): Promise<string[]> {
  for (const key of keys) await page.keyboard.down(key)
  await page.mouse.click(x, y)
  for (const key of keys) await page.keyboard.up(key)
  return (await read(page)).selected
}

test('cmd+click selects a sprite with everything inside it', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  const origin = await page.evaluate(async () => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    await bridge.dispatch({ type: 'project-new' })
    await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 0, panY: 0, zoom: 1 })
    for (const [x, y, width, height] of [
      [500, 200, 200, 200], // frame
      [520, 220, 60, 60], // inner
      [660, 300, 100, 60], // crossing the frame's right edge
      [500, 450, 60, 60], // apart
    ] as const) {
      const created = await bridge.dispatch({ type: 'sprite-create-empty', x, y, width, height })
      if (created.status !== 'applied') throw new Error('sprite-create-empty failed')
    }
    await bridge.dispatch({ type: 'selection-set', spriteIds: [] })
    const box = document.querySelector('.layer-stage canvas')!.getBoundingClientRect()
    return { x: box.left, y: box.top }
  })
  await page.keyboard.press('s')

  const frame = [origin.x + 610, origin.y + 380] as const
  const inner = [origin.x + 550, origin.y + 250] as const
  const apart = [origin.x + 530, origin.y + 480] as const

  expect(await click(page, ...frame, ['Meta'])).toEqual(['frame', 'inner'])
  expect(await click(page, ...inner, ['Meta'])).toEqual(['inner'])
  expect(await click(page, ...frame, [])).toEqual(['frame'])
  expect(await click(page, ...apart, [])).toEqual(['apart'])
  expect(await click(page, ...frame, ['Meta', 'Shift'])).toEqual(['frame', 'inner', 'apart'])
  expect(await click(page, ...frame, ['Meta', 'Alt'])).toEqual(['apart'])

  // A drag moves the frame with its contents, and nothing else.
  const before = await read(page)
  await page.keyboard.down('Meta')
  await page.mouse.move(...frame)
  await page.mouse.down()
  await page.mouse.move(frame[0] + 40, frame[1], { steps: 5 })
  await page.mouse.up()
  await page.keyboard.up('Meta')
  const after = await read(page)
  expect(after.x.map((x, i) => x - before.x[i]!)).toEqual([40, 40, 0, 0])
})
