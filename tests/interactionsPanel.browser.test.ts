import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import type { CanvasPageInfo, Frame } from '../shared/types'

/* the part of tests/fixtures/elementPanel.html's harness this suite drives */
declare const window: typeof globalThis.window & {
  commentPositionStore: { getState: () => { setPages: (pages: CanvasPageInfo[]) => void } }
  elementPanelHarness: {
    seed: (frame: Frame | Frame[]) => void
    select: (selector: string) => void
    undo: () => Promise<void>
  }
}

/* The Prototype tab of the element panel writes interactions into the frame
   HTML through the ordinary save path, one undo step per change. The panel
   updates before its PATCH reaches the interception handler, so each check
   waits for `saved` rather than reading it once the panel has changed. */
describe.skipIf(!findBrowserPath())('interactions panel', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  let saved: Frame

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(8_000)
    await page.setViewport({ width: 1000, height: 800 })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/frames/f' && request.method() === 'PATCH') {
        saved = { ...saved, ...JSON.parse(request.postData()!) }
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.elementPanelHarness)
    saved = {
      id: 'f',
      canvasId: 'c',
      name: 'Screen',
      x: 40,
      y: 60,
      width: 500,
      height: 400,
      createdAt: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
      html: '<!doctype html><html><head></head><body><button id="cta">Continue</button></body></html>',
    }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    const iframe = await (await page.waitForSelector('iframe'))!.contentFrame()
    await iframe.waitForSelector('#cta')
    await page.evaluate(() => window.elementPanelHarness.select('#cta'))
  }, 60_000)

  it('navigates to a section on another page and offers only frames for overlays', async () => {
    await page.evaluate((frame) => {
      const flow = { id: 'flow', name: 'Browse', x: 0, y: 0, width: 700, height: 700 }
      const child = { id: 'item', name: 'Product', x: 30, y: 30, width: 560, height: 560 }
      window.elementPanelHarness.seed([frame, { ...frame, id: 'product', pageId: 'another', name: 'Product' }])
      window.commentPositionStore.getState().setPages([
        { id: 'c:page1', name: 'Main' },
        { id: 'another', name: 'Shop', sections: [child, flow] },
      ])
      window.elementPanelHarness.select('#cta')
    }, saved)
    await page.locator('[role="tab"]::-p-text(Prototype)').click()
    await page.locator('button[aria-label="Add interaction"]').click()
    const destination = 'select[aria-label="Destination 1"]'
    await page.waitForSelector(destination)
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="navigate:product"'))
    const item = destination + ' option[value="section:another/item"]'
    expect(await page.$eval(item, (el) => el.textContent)).toContain('Browse / Product · Shop')
    await page.select(destination, 'section:another/item')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="section:another/item"'))
    await page.select('select[aria-label="Action 1"]', 'overlay')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="overlay:product"'))
    expect(await page.$('option[value="section:another/item"]')).toBeNull()
  })

  it('adds, edits, undoes and removes an interaction', async () => {
    const tab = await page.waitForSelector('[role="tab"]::-p-text(Prototype)')
    await tab!.click()
    await page.locator('button[aria-label="Add interaction"]').click()
    await page.waitForFunction(() => !!document.querySelector('select[aria-label="Trigger 1"]'))
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-on="click"'))
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="back"'))

    await page.select('select[aria-label="Trigger 1"]', 'key')
    await page.waitForFunction(() => !!document.querySelector('input[aria-label="Key 1"]'))
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-on="key:ArrowRight"'))

    await page.evaluate(() => window.elementPanelHarness.undo())
    await page.waitForFunction(() => !document.querySelector('input[aria-label="Key 1"]'))
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-on="click"'))

    await page.locator('button[aria-label="Remove interaction 1"]').click()
    await page.waitForFunction(() => !document.querySelector('select[aria-label="Trigger 1"]'))
    await vi.waitFor(() => expect(saved.html).not.toContain('data-doop-'))
  })
  /* the canvas draws nothing for a hidden element's hotspot, so the panel is
     where its interactions are seen and edited, as in Figma */
  it('shows and edits the interactions of a hidden element', async () => {
    saved = {
      ...saved,
      html:
        '<!doctype html><html><head></head><body><button id="cta">Continue</button>' +
        '<div style="opacity:0"><button id="pick" data-doop-on="click" data-doop-action="back">Select file</button></div>' +
        '</body></html>',
    }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    const iframe = await (await page.waitForSelector('iframe'))!.contentFrame()
    await iframe.waitForSelector('#pick')
    await page.evaluate(() => window.elementPanelHarness.select('#pick'))
    const tab = await page.waitForSelector('[role="tab"]::-p-text(Prototype)')
    await tab!.click()
    await page.waitForFunction(
      () => document.querySelector<HTMLSelectElement>('select[aria-label="Trigger 1"]')?.value === 'click',
    )
    await page.select('select[aria-label="Trigger 1"]', 'key')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-on="key:ArrowRight"'))
  })

  it('sets an overlay’s position, offset and close settings, one undo step each', async () => {
    const menu: Frame = {
      ...saved,
      id: 'menu',
      name: 'Menu',
      x: 700,
      width: 160,
      height: 120,
      html: '<!doctype html><html><head></head><body><p>Item</p></body></html>',
    }
    await page.evaluate((frames) => window.elementPanelHarness.seed(frames), [saved, menu])
    await page.evaluate(() => window.elementPanelHarness.select('#cta'))
    const tab = await page.waitForSelector('[role="tab"]::-p-text(Prototype)')
    await tab!.click()
    await page.locator('button[aria-label="Add interaction"]').click()
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="navigate:menu"'))

    await page.select('select[aria-label="Action 1"]', 'overlay')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="overlay:menu"'))
    /* a centred overlay at its defaults writes no settings */
    expect(saved.html).not.toContain('data-doop-overlay-')
    expect(await page.$eval('input[aria-label="Darken the background 1"]', (el) => el.checked)).toBe(true)

    /* anchored: the backdrop follows the position's default, and the overlay opens below the button */
    await page.select('select[aria-label="Overlay position 1"]', 'anchor')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-overlay-position="anchor"'))
    await vi.waitFor(() => expect(saved.html).toMatch(/data-doop-overlay-offset="0,[1-9]\d*"/))
    expect(saved.html).not.toContain('data-doop-overlay-backdrop')
    await page.waitForSelector('input[aria-label="Offset Y 1"]')

    await page.$eval('input[aria-label="Close when clicking outside 1"]', (el) => el.click())
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-overlay-close-outside="false"'))
    await page.$eval('input[aria-label="Darken the background 1"]', (el) => el.click())
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-overlay-backdrop="true"'))

    await page.evaluate(() => window.elementPanelHarness.undo())
    await vi.waitFor(() => expect(saved.html).not.toContain('data-doop-overlay-backdrop'))
    expect(saved.html).toContain('data-doop-overlay-close-outside="false"')
    await page.evaluate(() => window.elementPanelHarness.undo())
    await vi.waitFor(() => expect(saved.html).not.toContain('data-doop-overlay-close-outside'))
    expect(saved.html).toContain('data-doop-overlay-position="anchor"')

    /* swap keeps the settings */
    await page.select('select[aria-label="Action 1"]', 'swap-overlay')
    await vi.waitFor(() => expect(saved.html).toContain('data-doop-action="swap-overlay:menu"'))
    expect(saved.html).toContain('data-doop-overlay-position="anchor"')
  })
})
