import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* a drag replaces the canvas in the store on every step: the editor page reads
   none of it that a move changes, and the Layers rail shows no frame's box
   (.context/CODESTYLE.md#react-and-the-store), so neither draws again while
   the Inspector, which shows the box, follows the frame */
describe.skipIf(!findBrowserPath())('the editor page and the Layers rail on a frame drag', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await countRenders(page, {
      /* the image picker's input, which the page holds a ref to */
      CanvasPage: 'input[accept="image/*,.svg,.pdf,application/pdf"]',
      /* the rail's first row: the frame in front, not the one dragged */
      LayersRow: '[role="treeitem"]',
    })
    await openCanvasPage(page, [
      canvasFrame({ id: 'a', name: 'A', x: 0, y: 0, width: 200, height: 150 }),
      canvasFrame({ id: 'b', name: 'B', x: 260, y: 0, width: 200, height: 150 }),
      canvasFrame({ id: 'c', name: 'C', x: 520, y: 0, width: 200, height: 150 }),
    ])
  })

  const titleOf = (name: string) =>
    page.$$eval(
      '[data-frame-title]',
      (titles, name) => {
        const box = titles.find((el) => el.textContent?.trim() === name)!.getBoundingClientRect()
        return { x: box.left + 6, y: box.top + box.height / 2 }
      },
      name,
    )
  const inspectorX = () => page.$eval('[aria-label="X position"]', (el) => Number((el as HTMLInputElement).value))

  it('renders neither while a frame moves, and the Inspector follows it', async () => {
    /* a click on the frame's name selects it and opens the Inspector */
    const at = await titleOf('B')
    await page.mouse.click(at.x, at.y)
    await page.waitForSelector('[aria-label="X position"]')
    expect(await inspectorX()).toBe(260)
    await nextFrames(page)
    await resetRenderCounts(page)

    await page.mouse.down()
    for (let step = 1; step <= 5; step++) {
      await page.mouse.move(at.x + step * 20, at.y + step * 10)
      await nextFrames(page)
    }
    expect((await titleOf('B')).x).toBeGreaterThan(at.x)
    expect(await inspectorX()).toBeGreaterThan(260)
    expect(await renderCount(page, 'CanvasPage')).toBe(0)
    expect(await renderCount(page, 'LayersRow')).toBe(0)
    await page.mouse.up()

    /* the count does see a render: selecting the row's frame is one */
    await page.click('[role="treeitem"]')
    await page.waitForFunction(() => (window.renderCounts.LayersRow ?? 0) > 0)
  })
})
