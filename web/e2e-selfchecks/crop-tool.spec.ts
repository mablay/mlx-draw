// e2e-selfchecks/crop-tool.spec.ts
//
// The Crop tool with a real mouse and keyboard on a rotated sprite: edge and
// corner handles move the frame inward and stop at the sprite's edge, Enter
// applies, Escape and a tool switch leave the sprite alone, Backspace resets
// the frame instead of deleting the sprite.

import { expect, test, type Page } from '@playwright/test'

interface Point {
  x: number
  y: number
}

const SIZE = 1200
const SCALE = 0.25
const ROTATION = 30

/** The one sprite's state, and where a point of its original raster lies in the page. */
async function read(page: Page): Promise<{
  count: number
  raster: [number, number]
  tool: string
  undoable: number
  corners: Record<string, Point>
}> {
  return page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    const { useStageBridge } = (await load(
      'composables',
      'useStageBridge.ts',
    )) as typeof import('@/composables/useStageBridge')
    const stage = useStageBridge().activeStage()!
    const box = stage.container().getBoundingClientRect()
    const corners: Record<string, { x: number; y: number }> = {}
    for (const node of stage.find('.frame-handle')) {
      const at = node.getAbsolutePosition()
      corners[String(node.getAttr('frameHandle'))] = { x: at.x + box.left, y: at.y + box.top }
    }
    const state = bridge.snapshot()
    const sprite = state.sprites[0]!
    return {
      count: state.sprites.length,
      raster: [sprite.nativeWidth, sprite.nativeHeight] as [number, number],
      tool: state.activeTool,
      undoable: state.history.undoableCount,
      corners,
    }
  })
}

/** Drags a handle by whole raster pixels of the rotated sprite. */
async function drag(page: Page, handle: string, dx: number, dy: number): Promise<void> {
  const from = (await read(page)).corners[handle]!
  const turn = (ROTATION * Math.PI) / 180
  const x = dx * SCALE
  const y = dy * SCALE
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(
    from.x + x * Math.cos(turn) - y * Math.sin(turn),
    from.y + x * Math.sin(turn) + y * Math.cos(turn),
    { steps: 8 },
  )
  await page.mouse.up()
}

test('real drags crop a rotated sprite; Enter applies, leaving does not', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  await page.evaluate(
    async ({ size, scale, rotation }) => {
      const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
      const bridge = (await load(
        'application',
        'agentBridge.ts',
      )) as typeof import('@/application/agentBridge')
      const { createEmptySprite } = (await load(
        'canvas',
        'sprite.ts',
      )) as typeof import('@/canvas/sprite')
      const { useDocumentStore } = (await load(
        'composables',
        'useDocumentStore.ts',
      )) as typeof import('@/composables/useDocumentStore')
      await bridge.dispatch({ type: 'project-new' })
      await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 0, panY: 0, zoom: 1 })
      const sprite = createEmptySprite(size, size, {
        x: 640,
        y: 150,
        scaleX: scale,
        scaleY: scale,
        rotation,
      })
      useDocumentStore().addSprite(sprite)
      await bridge.dispatch({ type: 'sprite-fill', spriteId: sprite.id, color: '#cc3322' })
      await bridge.dispatch({ type: 'selection-set', spriteIds: [sprite.id] })
    },
    { size: SIZE, scale: SCALE, rotation: ROTATION },
  )
  const start = await read(page)
  const panel = page.locator('.crop-panel')

  await page.keyboard.press('Shift+C')
  await expect(panel).toContainText('1200 × 1200')
  expect(Object.keys((await read(page)).corners)).toHaveLength(8)

  // Outward stops at the edge; Backspace resets and keeps the sprite.
  await drag(page, 'left', -120, 0)
  await expect(panel).toContainText('1200 × 1200')
  await drag(page, 'left', 120, 0)
  await expect(panel).toContainText(/10[78]\d × 1200/)
  await page.keyboard.press('Backspace')
  await expect(panel).toContainText('1200 × 1200')
  expect((await read(page)).count).toBe(1)

  // Leaving, either way, changes nothing.
  await drag(page, 'top', 0, 200)
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await page.keyboard.press('Shift+C')
  await drag(page, 'top', 0, 200)
  await page.keyboard.press('s')
  await expect(panel).toBeHidden()
  const left = await read(page)
  expect([left.raster, left.undoable]).toEqual([start.raster, start.undoable])

  // An edge and a corner in one crop, applied as one step.
  await page.keyboard.press('Shift+C')
  await drag(page, 'left', 120, 0)
  await drag(page, 'bottom-right', -80, -160)
  await page.keyboard.press('Enter')
  await expect(panel).toBeHidden()
  const cropped = await read(page)
  expect(cropped.tool).toBe('select')
  expect(cropped.undoable).toBe(start.undoable + 1)
  expect(Math.abs(cropped.raster[0] - 1000)).toBeLessThanOrEqual(8)
  expect(Math.abs(cropped.raster[1] - 1040)).toBeLessThanOrEqual(8)

  await page.keyboard.press('Meta+z')
  expect((await read(page)).raster).toEqual(start.raster)
})
