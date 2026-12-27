// e2e-selfchecks/transform-orientation.spec.ts
//
// Real mouse drags on the selection handles: after a drag across the opposite
// edge or a rotation past 45°, the rotate handle is back on the topmost edge
// and the frame fits the sprite, also after undo.

import { expect, test, type Page } from '@playwright/test'

interface Point {
  x: number
  y: number
}

/** The selected sprite's stored placement and the handles' places in the page. */
async function read(page: Page): Promise<{
  transform: { scaleX: number; scaleY: number; rotation: number }
  raster: [number, number]
  handles: Record<string, Point>
}> {
  return page.evaluate(async () => {
    // Let Vue and the handles catch up with the last commit.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const { useStageBridge } = (await load(
      'composables',
      'useStageBridge.ts',
    )) as typeof import('@/composables/useStageBridge')
    const { useDocumentStore } = (await load(
      'composables',
      'useDocumentStore.ts',
    )) as typeof import('@/composables/useDocumentStore')
    const stage = useStageBridge().activeStage()!
    const box = stage.container().getBoundingClientRect()
    const handles: Record<string, { x: number; y: number }> = {}
    for (const name of ['rotater', 'middle-left', 'middle-right', 'top-center', 'bottom-center']) {
      const at = stage.findOne(`.${name}`)!.getAbsolutePosition()
      handles[name] = { x: at.x + box.left, y: at.y + box.top }
    }
    const sprite = useDocumentStore().sprites.value[0]!
    const { scaleX, scaleY, rotation } = sprite.transform
    return {
      transform: { scaleX, scaleY, rotation },
      raster: [sprite.content.width, sprite.content.height] as [number, number],
      handles,
    }
  })
}

async function drag(
  page: Page,
  from: Point,
  to: Point,
  beforeRelease?: () => Promise<void>,
): Promise<void> {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 12 })
  await beforeRelease?.()
  await page.mouse.up()
}

test('real handle drags keep the rotate handle on the topmost edge', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  await page.evaluate(async () => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    await bridge.dispatch({ type: 'project-new' })
    await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 0, panY: 0, zoom: 1 })
    const created = await bridge.dispatch({
      type: 'sprite-create-empty',
      x: 560,
      y: 350,
      width: 200,
      height: 100,
    })
    if (created.status !== 'applied') throw new Error('sprite-create-empty failed')
  })
  await page.keyboard.press('s')

  const expectHandleOnTop = (
    { handles }: Awaited<ReturnType<typeof read>>,
    width: number,
    height: number,
    label: string,
  ): void => {
    const { rotater, 'top-center': top, 'bottom-center': bottom } = handles
    expect(rotater!.y, `${label}: the rotate handle is above the frame`).toBeLessThan(top!.y - 30)
    expect(bottom!.y - top!.y, `${label}: frame height`).toBeCloseTo(height, -1)
    expect(
      Math.abs(handles['middle-right']!.x - handles['middle-left']!.x),
      `${label}: frame width`,
    ).toBeCloseTo(width, -1)
  }

  const start = await read(page)
  expectHandleOnTop(start, 200, 100, 'start')

  // Left to right: drag the right edge past the left one.
  const right = start.handles['middle-right']!
  await drag(page, right, { x: right.x - 400, y: right.y }, async () =>
    expectHandleOnTop(await read(page), 200, 100, 'during the mirroring drag'),
  )
  const mirrored = await read(page)
  expectHandleOnTop(mirrored, 200, 100, 'mirrored left to right')
  expect(mirrored.transform.rotation).toBeCloseTo(0)
  expect(mirrored.transform.scaleX).toBeLessThan(0)
  expect(mirrored.transform.scaleY).toBeGreaterThan(0)

  // Top to bottom: drag the bottom edge past the top one.
  const bottom = mirrored.handles['bottom-center']!
  await drag(page, bottom, { x: bottom.x, y: bottom.y - 200 })
  const upsideDown = await read(page)
  expectHandleOnTop(upsideDown, 200, 100, 'mirrored top to bottom')
  expect(upsideDown.transform.scaleY).toBeGreaterThan(0)

  // Rotate by about a quarter turn: from above the centre to its right.
  const centre = {
    x: (upsideDown.handles['middle-left']!.x + upsideDown.handles['middle-right']!.x) / 2,
    y: (upsideDown.handles['top-center']!.y + upsideDown.handles['bottom-center']!.y) / 2,
  }
  await drag(page, upsideDown.handles.rotater!, { x: centre.x + 100, y: centre.y })
  const turned = await read(page)
  expectHandleOnTop(turned, 100, 200, 'turned by 90°')
  expect(Math.abs(turned.transform.rotation)).toBeLessThan(2)
  expect(turned.raster).toEqual([start.raster[1], start.raster[0]])

  // A half turn leaves the stored rotation and the raster size as they were.
  const middle = {
    x: (turned.handles['middle-left']!.x + turned.handles['middle-right']!.x) / 2,
    y: (turned.handles['top-center']!.y + turned.handles['bottom-center']!.y) / 2,
  }
  await drag(page, turned.handles.rotater!, { x: middle.x, y: middle.y + 150 })
  expectHandleOnTop(await read(page), 100, 200, 'turned by a further 180°')
  await page.keyboard.press('ControlOrMeta+z')
  expectHandleOnTop(await read(page), 100, 200, 'half turn undone')

  await page.keyboard.press('ControlOrMeta+z')
  const undone = await read(page)
  expectHandleOnTop(undone, 200, 100, 'turn undone')
  expect(undone.raster).toEqual(start.raster)
})
