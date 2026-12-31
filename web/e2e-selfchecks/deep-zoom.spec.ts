// e2e-selfchecks/deep-zoom.spec.ts
//
// The canvas at both ends of its zoom range, with a real wheel and mouse. At
// the deepest zoom a small drag still places an empty sprite, shaped like the
// drag and drawn where it was dragged, while a drag of a few screen pixels
// places nothing. Zoomed out the furthest, a drag places its sprite as well.

import { expect, test, type Page } from '@playwright/test'

const MIN_ZOOM = 0.000_001
const MAX_ZOOM = 1_000_000_000
/** A few wheel notches below the limit. */
const START_ZOOM = 0.9 * MAX_ZOOM

async function read(page: Page) {
  return page.evaluate(async () => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    const { useDocumentStore } = (await load(
      'composables',
      'useDocumentStore.ts',
    )) as typeof import('@/composables/useDocumentStore')
    const doc = useDocumentStore()
    return {
      tool: bridge.snapshot().activeTool,
      view: { ...doc.canvasSettings.value },
      sprites: doc.sprites.value.map((sprite) => ({
        id: sprite.id,
        width: sprite.content.width,
        height: sprite.content.height,
        ...sprite.transform,
      })),
    }
  })
}

test('a small drag at the deepest zoom places a sprite of its shape', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  // World point (3000, 2000) under the pointer: far from the origin, where
  // the pan offset is largest.
  await page.evaluate(async (zoom) => {
    const bridge = (await import(
      ['/src', 'application', 'agentBridge.ts'].join('/')
    )) as typeof import('@/application/agentBridge')
    await bridge.dispatch({ type: 'project-new' })
    await bridge.dispatch({
      type: 'viewport-pan-zoom',
      panX: 500 - 3000 * zoom,
      panY: 300 - 2000 * zoom,
      zoom,
    })
  }, START_ZOOM)

  await page.mouse.move(500, 300)
  await page.keyboard.down('Shift')
  for (let notch = 0; notch < 5; notch++) await page.mouse.wheel(0, -100)
  await page.keyboard.up('Shift')
  await expect.poll(async () => (await read(page)).view.zoom).toBe(MAX_ZOOM)

  await page.keyboard.press('e')
  const drag = async (dx: number, dy: number): Promise<void> => {
    await page.mouse.move(500, 300)
    await page.mouse.down()
    await page.mouse.move(500 + dx, 300 + dy, { steps: 4 })
    await page.mouse.up()
  }
  expect((await read(page)).tool).toBe('empty-sprite')
  await drag(2, 2)
  expect((await read(page)).sprites).toHaveLength(0)

  await drag(80, 40)
  const { sprites, view } = await read(page)
  expect(sprites).toHaveLength(1)
  const sprite = sprites[0]!
  expect([sprite.width, sprite.height]).toEqual([1448, 724])
  expect(sprite.width * sprite.scaleX * view.zoom).toBeCloseTo(80, 2)
  expect(sprite.height * sprite.scaleY * view.zoom).toBeCloseTo(40, 2)

  // Filled, it covers exactly the dragged pixels.
  const edges = await page.evaluate(async (id) => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    const { useStageBridge } = (await load(
      'composables',
      'useStageBridge.ts',
    )) as typeof import('@/composables/useStageBridge')
    await bridge.dispatch({ type: 'sprite-fill', spriteId: id, color: '#cc3322' })
    await bridge.dispatch({ type: 'selection-set', spriteIds: [] })
    const stage = useStageBridge().activeStage()!
    stage.draw()
    const box = stage.container().getBoundingClientRect()
    const canvas = stage.getLayers()[0]!.toCanvas({ pixelRatio: 1 })
    const ctx = canvas.getContext('2d')!
    const red = (x: number, y: number): boolean =>
      ctx.getImageData(x - box.left, y - box.top, 1, 1).data[0]! > 150
    return {
      inside: [red(502, 302), red(577, 302), red(502, 337), red(577, 337)],
      outside: [red(497, 320), red(582, 320), red(540, 297), red(540, 342)],
    }
  }, sprite.id)
  expect(edges.inside).toEqual([true, true, true, true])
  expect(edges.outside).toEqual([false, false, false, false])
})

test('a drag at the widest zoom places a sprite of its shape', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  await page.evaluate(async (zoom) => {
    const bridge = (await import(
      ['/src', 'application', 'agentBridge.ts'].join('/')
    )) as typeof import('@/application/agentBridge')
    await bridge.dispatch({ type: 'project-new' })
    await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 500, panY: 300, zoom })
  }, 1.1 * MIN_ZOOM)

  await page.mouse.move(500, 300)
  await page.keyboard.down('Shift')
  for (let notch = 0; notch < 5; notch++) await page.mouse.wheel(0, 100)
  await page.keyboard.up('Shift')
  await expect.poll(async () => (await read(page)).view.zoom).toBe(MIN_ZOOM)

  await page.keyboard.press('e')
  await page.mouse.down()
  await page.mouse.move(580, 340, { steps: 4 })
  await page.mouse.up()
  const { sprites, view } = await read(page)
  expect(sprites).toHaveLength(1)
  const sprite = sprites[0]!
  expect([sprite.width, sprite.height]).toEqual([1448, 724])
  expect(sprite.x * view.zoom + view.panX).toBeCloseTo(500, 2)
  expect(sprite.y * view.zoom + view.panY).toBeCloseTo(300, 2)
  expect(sprite.width * sprite.scaleX * view.zoom).toBeCloseTo(80, 2)
  expect(sprite.height * sprite.scaleY * view.zoom).toBeCloseTo(40, 2)
})
