import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/* A mouse's Back and Forward buttons move the browser's history, which on a
   canvas is the pages opened before it (in the desktop app, the last tab). */
describe.skipIf(!findBrowserPath())("a mouse's side buttons on the canvas", { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1200, height: 800 })
  })

  it('leave the history alone over the stage, a frame and the chrome', async () => {
    await openCanvasPage(page, [canvasFrame({ id: 'a', name: 'A', x: 0, y: 0, width: 400, height: 300 })])
    /* an entry on each side, so both buttons have somewhere to go */
    await page.evaluate(() => {
      history.pushState(history.state, '', '#opened')
      history.pushState(history.state, '', '#later')
      history.back()
    })
    await page.waitForFunction(() => location.hash === '#opened')
    const frame = (await page.waitForSelector('iframe[title="A"]'))!
    const box = (await frame.boundingBox())!
    const spots = [
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      { x: box.x + box.width + 40, y: box.y + box.height / 2 },
      { x: 20, y: 20 },
    ]
    for (const { x, y } of spots) {
      for (const button of ['back', 'forward'] as const) {
        await page.mouse.click(x, y, { button })
        await sleep(100)
        expect(await page.evaluate(() => location.hash)).toBe('#opened')
      }
    }
  })
})
