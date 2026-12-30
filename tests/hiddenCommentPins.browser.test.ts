import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

/* The Comment tool used to show hidden pins only while it was in use, so the pin of a comment someone had just posted
   went away with the tool. */
describe.skipIf(!findBrowserPath())('comment pins hidden with ⇧C', () => {
  const pages = pagePerTest()
  let page: Page

  const pins = () => page.$$eval('[data-comment-pin]', (found) => found.length)
  const tool = () => page.evaluate(() => window.canvasPageHarness.tool())

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1600, height: 1000 })
    /* hidden before the canvas opens, as an earlier visit left them; a frame's own document has no storage */
    await page.evaluateOnNewDocument(() => {
      if (window === window.top) localStorage.setItem('doop:view-options', '{"comments":false}')
    })
    await openCanvasPage(page, [canvasFrame({ id: 'f', name: 'Hero', x: 0, y: 0, width: 300, height: 200 })])
    await page.evaluate(() => {
      const comment = { canvasId: 'c', frameId: 'f', snippet: '', from: 'Tester', at: 0, x: 40, y: 60 }
      window.canvasPageHarness.setComments([{ ...comment, id: 'one', text: 'Tighter here' }])
    })
  })

  it('come back with the Comment tool and stay when it is put away', async () => {
    expect(await pins()).toBe(0)
    await page.keyboard.press('KeyC')
    await expect.poll(tool).toBe('comment')
    await expect.poll(pins).toBe(1)
    await page.keyboard.press('KeyV')
    await expect.poll(tool).toBe('select')
    expect(await pins()).toBe(1)
  })

  it('take the Comment tool with them, and say so', async () => {
    await page.keyboard.press('KeyC')
    await expect.poll(pins).toBe(1)
    await page.keyboard.down('Shift')
    await page.keyboard.press('KeyC')
    await page.keyboard.up('Shift')
    await expect.poll(pins).toBe(0)
    expect(await tool()).toBe('select')
    expect(await page.$eval('[data-slot="toast"]', (toast) => toast.textContent)).toBe('Comments hidden')
  })
})
