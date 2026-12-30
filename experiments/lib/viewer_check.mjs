// Uses a viewer page in a browser and prints what it showed: node viewer_check.mjs <address> <steps as JSON>
import { createRequire } from 'node:module'

const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))('@playwright/test')
const [, , address, steps] = process.argv
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('requestfailed', request => errors.push(`not loaded: ${request.url()}`))
  await page.goto(address)
  const seen = []
  for (const [what, name, value] of JSON.parse(steps)) {
    if (what === 'press') await page.locator(`button[data-name="${name}"][data-value="${value}"]`).click()
    if (what === 'slide') await page.locator(`input[data-name="${name}"]`).fill(String(value))
    if (what === 'down') await page.keyboard.down(name)
    if (what === 'up') await page.keyboard.up(name)
    if (what === 'zoom') await page.locator(`[data-zoom="${name}"]`).click()
    if (what === 'settle') await page.waitForTimeout(400) // the address follows a little later
    await page.waitForFunction(() => [...document.querySelectorAll('main img.show')].every(i => i.complete && i.naturalWidth))
    seen.push(await page.evaluate(() => ({
      picture: decodeURIComponent(document.querySelector('main img.show').getAttribute('src')),
      controls: [...document.querySelectorAll('#controls h2')].map(e => e.textContent),
      moved: [...document.querySelectorAll('#controls h2.moved')].map(e => e.textContent),
      swaps: [...document.querySelectorAll('#swaps button:not([hidden])')].map(e => e.textContent),
      address: location.href,
      place: document.querySelector('main img.show').style.transform,
      info: document.querySelector('#info').innerText,
    })))
  }
  console.log(JSON.stringify({ seen, errors }))
} finally {
  await browser.close()
}
