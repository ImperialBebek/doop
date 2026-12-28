import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, prepareCanvasPage, showCanvasPage } from './canvasPageFixture'

declare global {
  interface Window {
    frameParses: number
  }
}

/* Parsing a frame's HTML takes some 10 ms on a big frame. The Layers panel, the element
   panel, the composer's scope chip and the layer menu all read the same frame, and
   share one parse per change of its HTML (layerTreeOf, readDocument). */
describe.skipIf(!findBrowserPath())('parses of a frame with a layer selected', () => {
  const pages = pagePerTest()
  let page: Page
  const board = canvasFrame({ id: 'f', name: 'Board', x: 0, y: 0, width: 320, height: 240 })
  board.html = '<body data-parse-probe><div id="a" style="height:60px;background:red">A</div><div id="b">B</div></body>'
  const other = canvasFrame({ id: 'g', name: 'Other', x: 400, y: 0, width: 200, height: 120 })

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1600, height: 900 })
    await prepareCanvasPage(page)
    await page.evaluateOnNewDocument(() => {
      window.frameParses = 0
      const parse = DOMParser.prototype.parseFromString
      DOMParser.prototype.parseFromString = function (html, type) {
        if (html.includes('data-parse-probe')) window.frameParses++
        return parse.call(this, html, type)
      }
    })
    await showCanvasPage(page, [board, other])
    await page.click('[data-row-key="f"]')
    await page.click('[data-row-key="f|#a"]')
    await page.waitForSelector('input[aria-label="Fill color"]')
  })

  const parses = () => page.evaluate(() => window.frameParses)
  const reset = () => page.evaluate(() => void (window.frameParses = 0))
  const settled = () => new Promise((resolve) => setTimeout(resolve, 500))

  it('parses the frame once for a save from the element panel', async () => {
    const saves: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/frames/f') saves.push(request.url())
    })
    await page.click('input[aria-label="Fill color"]', { count: 3 })
    await page.keyboard.sendCharacter('FFFF00')
    await reset()
    await page.keyboard.press('Enter')
    await expect.poll(() => saves.length).toBe(1)
    await settled()
    expect(await parses()).toBe(1)
  })

  it('opens the layer menu without parsing the frame again', async () => {
    await settled()
    await reset()
    await page.click('[data-row-key="f|#a"]', { button: 'right' })
    await page.waitForSelector('[role="menu"]')
    await settled()
    expect(await parses()).toBe(0)
  })

  it('leaves the frame unparsed while another frame changes', async () => {
    await settled()
    await reset()
    for (let x = 401; x <= 410; x++) await page.evaluate((x) => window.canvasPageHarness.patchFrame('g', { x }), x)
    await page.evaluate(() => window.canvasPageHarness.patchFrame('g', { html: '<body>edited</body>' }))
    await settled()
    expect(await parses()).toBe(0)
  })
})
