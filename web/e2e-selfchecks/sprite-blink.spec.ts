// e2e-selfchecks/sprite-blink.spec.ts
//
// Entering a sprite's row in the Sprites Panel blinks its outline on the
// canvas once, at the sprite's place, and leaves the selection alone.

import { expect, test, type Page } from '@playwright/test'

/** The blinking outline's place on the canvas, or null while there is none. */
async function outline(
  page: Page,
): Promise<{ x: number; y: number; width: number; height: number; opacity: number } | null> {
  return page.evaluate(async () => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const { useStageBridge } = (await load(
      'composables',
      'useStageBridge.ts',
    )) as typeof import('@/composables/useStageBridge')
    const node = useStageBridge().activeStage()!.findOne('.sprite-outline-blink')
    if (!node) return null
    const { x, y, width, height } = node.getClientRect({ skipStroke: true })
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      opacity: node.opacity(),
    }
  })
}

test('entering a sprite row blinks the sprite outline once', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('.layer-stage canvas')
  const ids = await page.evaluate(async () => {
    const load = (...parts: string[]): Promise<unknown> => import(`/src/${parts.join('/')}`)
    const bridge = (await load(
      'application',
      'agentBridge.ts',
    )) as typeof import('@/application/agentBridge')
    await bridge.dispatch({ type: 'project-new' })
    await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 0, panY: 0, zoom: 1 })
    for (const x of [300, 520]) {
      await bridge.dispatch({ type: 'sprite-create-empty', x, y: 200, width: 160, height: 120 })
    }
    const sprites = bridge.snapshot().sprites.map((sprite) => sprite.id)
    // A selection keeps the panel open.
    await bridge.dispatch({ type: 'selection-set', spriteIds: [sprites[1]!] })
    return sprites
  })
  const row = page.locator(`[data-sprite-id="${ids[0]}"]`)
  await expect(row).toBeVisible()
  expect(await outline(page)).toBeNull()

  await row.hover()
  const shown = await outline(page)
  expect(shown).toMatchObject({ x: 300, y: 200, width: 160, height: 120 })
  expect(shown!.opacity).toBeGreaterThan(0)
  await expect(row).not.toHaveClass(/selected/)

  // It ends by itself while the pointer stays, and entering again repeats it.
  await expect.poll(() => outline(page), { timeout: 3000 }).toBeNull()
  await page.mouse.move(300, 500)
  await row.hover()
  expect(await outline(page)).not.toBeNull()
  if (process.env.BLINK_SHOT) await page.screenshot({ path: process.env.BLINK_SHOT })
})
