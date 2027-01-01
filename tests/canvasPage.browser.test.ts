import { describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import type { DesignDecision } from '../shared/types'
import { findBrowserPath } from '../server/render/screenshot'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

const board = canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 300, height: 200 })

/* What the canvas page puts around the board: the dialogs its link asks for, Design memory's toast and a phone's sheets. */
describe.skipIf(!findBrowserPath())('the canvas page', () => {
  const pages = pagePerTest()
  const dialog = (text: string) => `[role="dialog"] ::-p-text(${text})`
  const search = (page: Page) => page.evaluate(() => location.search)

  it.each([
    { asks: 'connect=1', opens: 'Choose your agent' },
    { asks: 'import=website', opens: 'Import a website' },
  ])('opens the dialog ?$asks names, and takes it off the URL alone', async ({ asks, opens }) => {
    const page = await pages.open()
    await openCanvasPage(page, [board], `?${asks}&kept=1`)
    await page.waitForSelector(dialog(opens))
    expect(await search(page)).toBe('?kept=1')
  })

  it('opens neither for someone who can only look', async () => {
    const page = await pages.open()
    await openCanvasPage(page, [board], '?connect=1&import=website', { role: 'view' })
    await page.waitForSelector('::-p-text(View only)')
    expect(await page.$('[role="dialog"]')).toBeNull()
    expect(await search(page)).toBe('')
  })

  it('says in Import why a GitHub install failed', async () => {
    const page = await pages.open()
    await openCanvasPage(page, [board], '?ghError=Nobody+approved+it')
    await page.waitForSelector(dialog('Nobody approved it'))
    expect(await search(page)).toBe('')
  })

  describe("Design memory's toast", () => {
    const decision = (id: string, text: string, at: number): DesignDecision => ({
      id,
      text,
      source: 'chat',
      from: 'Ada',
      at,
    })
    const remember = (page: Page, memory: Parameters<typeof window.canvasPageHarness.remember>[0]) =>
      page.evaluate((memory) => window.canvasPageHarness.remember(memory), memory)
    const toasts = (page: Page) =>
      page.evaluate(() => {
        const texts = [...document.querySelectorAll('button')].map((button) => button.textContent ?? '')
        return texts.filter((text) => text.includes('Saved to Memory'))
      })

    it('tells of a decision made while the page is open, not of those it opened with', async () => {
      const page = await pages.open()
      await page.setViewport({ width: 1400, height: 900 })
      await openCanvasPage(page, [board])
      await remember(page, { decisions: [decision('old', 'No serif', 1)] })
      await nextFrames(page)
      expect(await toasts(page)).toEqual([])

      const later = Date.now() + 1000
      await remember(page, { decisions: [decision('new', 'Blue buttons', later), decision('old', 'No serif', 1)] })
      await page.waitForSelector('::-p-text(Blue buttons)')
      expect(await toasts(page)).toEqual(['Saved to MemoryBlue buttons'])
      /* the older one is the newest again once this one is deleted */
      await remember(page, { decisions: [decision('old', 'No serif', 1)] })
      await nextFrames(page)
      expect(await toasts(page)).toEqual([])
    })
  })

  it.each(['solid', 'stacked'])('keeps the %s frame picker within the phone viewport', async (type) => {
    const page = await pages.open()
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    const gradient = type === 'stacked' ? 'background-image:linear-gradient(red,blue)' : ''
    await openCanvasPage(page, [
      { ...board, html: '<body style="background-color:#f5f5f5;' + gradient + '">Card</body>' },
    ])
    await page.tap('[data-frame-title]')
    await page.locator('button[aria-label="Edit fill"]').click()
    if (type === 'stacked') await page.locator('[aria-label="Pick stop color"]').click()
    await page.waitForSelector('[data-slot=popover-content] .react-colorful', { visible: true })
    await expect
      .poll(() =>
        page.$$eval(
          '[data-slot="popover-content"]',
          (els) =>
            els.length > 0 &&
            els.every((el) => {
              const rect = el.getBoundingClientRect()
              return (
                rect.width > 0 &&
                rect.left >= 0 &&
                rect.right <= innerWidth &&
                rect.top >= 0 &&
                rect.bottom <= innerHeight
              )
            }),
        ),
      )
      .toBe(true)
  })

  it("opens a phone's properties as a sheet, which closes without letting the frame go", async () => {
    const page = await pages.open()
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await openCanvasPage(page, [board])
    await page.click('[data-frame-title]')
    const X = '[role="dialog"] [aria-label="X position"]'
    await page.waitForSelector(X)
    await page.keyboard.press('Escape')
    /* it slides away, over the board until it has */
    await page.waitForFunction(() => !document.querySelector('[role="dialog"], [data-slot="sheet-overlay"]'))
    await page.click('[data-frame-title]')
    await page.waitForSelector(X)
  })

  it('draws the bar again, not the page, as people come and go', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1400, height: 900 })
    await countRenders(page, { CanvasPage: 'input[accept="image/*,.svg,.pdf,application/pdf"]' })
    await openCanvasPage(page, [board])
    await nextFrames(page)
    await resetRenderCounts(page)
    await page.evaluate(() =>
      window.canvasPageHarness.join({ clientId: 'grace', name: 'Grace', color: '#e33', kind: 'user' }),
    )
    await page.waitForSelector('[data-slot="top-bar"] ::-p-text(2 online)')
    await page.evaluate(() => window.canvasPageHarness.leave('grace'))
    await page.waitForSelector('[data-slot="top-bar"] ::-p-text(1 online)')
    expect(await renderCount(page, 'CanvasPage')).toBe(0)
  })
})
