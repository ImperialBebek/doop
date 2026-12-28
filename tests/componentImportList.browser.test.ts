import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'

/* The import list holds every canvas the person can open. With more than the
   panel fits, each card keeps its height and the list scrolls; a card squeezed
   to fit showed as a bare ring, a stack of grey lines. */
describe.skipIf(!findBrowserPath())('importing components: the canvas list', { timeout: 30_000 }, () => {
  const pages = pagePerTest()

  it('keeps every card whole and scrolls when the canvases outgrow the panel', async () => {
    const page = await pages.open()
    await page.goto(fixtureUrl('componentImportList.html'))
    await page.waitForSelector('[data-import-canvas]')

    const layout = await page.evaluate(() => {
      const list = document.querySelector('[data-import-canvas]')!.parentElement!
      return {
        heights: [...document.querySelectorAll('[data-import-canvas]')].map(
          (card) => card.getBoundingClientRect().height,
        ),
        scrolls: list.scrollHeight > list.clientHeight,
      }
    })
    expect(layout.heights).toHaveLength(30)
    /* the 112px preview and the two-line caption under it */
    expect(Math.min(...layout.heights)).toBeGreaterThan(140)
    expect(layout.scrolls).toBe(true)
  })
})
