import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* a store read that returns a new empty list on a canvas without tokens
   (`?? []`) is a change on every store update, a camera step among them
   (.context/CODESTYLE.md#react-and-the-store): the Tokens tab stays still
   while the camera moves */
describe.skipIf(!findBrowserPath())('the Tokens tab on a pan', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await countRenders(page, { TokensSection: '[role="radiogroup"][aria-label="Theme"]' })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 800, height: 600 })])
    await page.click('[role="tab"][title="Tokens"]')
    await page.waitForSelector('[role="radiogroup"][aria-label="Theme"]')
  })

  it('renders no Tokens tab on a pan over a canvas without tokens', async () => {
    const at = await page.$eval('.stage', (el) => {
      const b = el.getBoundingClientRect()
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    })
    await page.mouse.move(at.x, at.y)
    await nextFrames(page)
    await resetRenderCounts(page)
    const before = await page.$eval('.world', (el) => getComputedStyle(el).transform)
    for (let step = 0; step < 5; step++) {
      await page.mouse.wheel({ deltaX: 60, deltaY: 60 })
      await nextFrames(page)
    }
    expect(await page.$eval('.world', (el) => getComputedStyle(el).transform)).not.toBe(before)
    expect(await renderCount(page, 'TokensSection')).toBe(0)

    /* the count does see a render: new tokens are one */
    await page.evaluate(() =>
      window.canvasPageHarness.setTokens(
        [{ name: '--color-brand', type: 'color', value: '#0177d3', order: 0, updatedAt: 0, updatedBy: 'Tester' }],
        [],
      ),
    )
    await page.waitForFunction(() => (window.renderCounts.TokensSection ?? 0) > 0)
  })
})
