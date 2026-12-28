import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* the camera reaches the screen behind React's back (Stage's store
   subscription), so a zoom or a pan with nothing drawn renders no Stage */
describe.skipIf(!findBrowserPath())('the Stage on a camera move', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await countRenders(page, { Stage: '.stage' })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 800, height: 600 })])
  })

  const zoom = () => page.$eval('[aria-label="Zoom level"] span', (el) => parseInt(el.textContent ?? '', 10))
  const nextFrames = () =>
    page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

  it('renders no Stage on a zoom or a pan with the default tool', async () => {
    const at = await page.$eval('.stage', (el) => {
      const b = el.getBoundingClientRect()
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    })
    await page.mouse.move(at.x, at.y)
    const before = await zoom()
    await resetRenderCounts(page)
    await page.keyboard.down('Control')
    for (let step = 0; step < 5; step++) {
      await page.mouse.wheel({ deltaY: 40 })
      await nextFrames()
    }
    await page.keyboard.up('Control')
    expect(await zoom()).toBeLessThan(before)
    for (let step = 0; step < 5; step++) {
      await page.mouse.wheel({ deltaX: 60, deltaY: 60 })
      await nextFrames()
    }
    /* past the 250ms the Stage waits for the zoom to settle */
    await new Promise((r) => setTimeout(r, 400))
    await nextFrames()
    expect(await renderCount(page, 'Stage')).toBe(0)

    /* the count does see a render: a new tool is one */
    await page.keyboard.press('KeyP')
    await page.waitForFunction(() => (window.renderCounts.Stage ?? 0) > 0)
  })
})
