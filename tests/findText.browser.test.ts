import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { frameBarrier, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('Find and Replace', () => {
  const pages = pagePerTest()

  it('skips identical replacements but saves a change of case', async () => {
    const page = await pages.open()
    const frame = canvasFrame({ id: 'card', name: 'Card', x: 0, y: 0, width: 400, height: 300 })
    frame.html = '<p>Price</p>'
    await openCanvasPage(page, [frame])
    const saves: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && request.url().endsWith('/api/frames/card')) saves.push(request.postData()!)
    })
    await page.keyboard.down('Meta')
    await page.keyboard.down('Alt')
    await page.keyboard.press('f')
    await page.keyboard.up('Alt')
    await page.keyboard.up('Meta')
    await page.type('input[aria-label="Find"]', 'price')
    await page.type('input[aria-label="Replace with"]', 'Price')
    await page.keyboard.press('Enter')
    await page.click('button::-p-text(Replace all)')
    await frameBarrier(page, 'iframe[title="Card"]')
    expect(saves).toEqual([])
    await page.click('input[aria-label="Replace with"]', { count: 3 })
    await page.keyboard.type('price')
    await page.click('button::-p-text(Replace all)')
    await expect.poll(() => saves).toEqual([expect.stringContaining('<p>price</p>')])
  }, 30_000)
})
