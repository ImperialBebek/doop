import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { FRAME_CLIP_KEY } from '../src/lib/clipboardKeys'
import { nextFrames, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

/* The empty canvas's Paste reads the clipboard when its menu opens: the Stage
   is not drawn again on a copy, and a frame copied in another tab reaches this
   one only through localStorage. */
describe.skipIf(!findBrowserPath())("the empty canvas's Paste", () => {
  const pages = pagePerTest()

  it('opens the canvas menu on a long press even without a native context menu', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1400, height: 900, hasTouch: true })
    await openCanvasPage(page, [])
    /* Some devices only send pointer events. Exercise the menu's own
       long-press timer even on a browser that sends a contextmenu too. */
    await page.evaluate(() => {
      window.addEventListener(
        'contextmenu',
        (e) => {
          if (!e.isTrusted) return
          e.preventDefault()
          e.stopImmediatePropagation()
        },
        true,
      )
    })
    const touch = await page.touchscreen.touchStart(700, 450)
    try {
      await page.waitForSelector('[role="menuitem"]', { timeout: 5000 })
      expect(await page.$eval('[role="menu"]', (menu) => menu.textContent)).toContain('New frame')
    } finally {
      await touch.end()
    }
  })

  it('is there for a frame copied after the canvas was drawn', { timeout: 20_000 }, async () => {
    const page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 300, height: 200 })])
    const frame = await page.$eval('iframe[data-doop-frame]', (el) => el.getBoundingClientRect().toJSON())
    await nextFrames(page)

    await page.evaluate(
      (key) =>
        localStorage.setItem(
          key,
          JSON.stringify({ frames: [{ name: 'Copied', html: '<p>hi</p>', x: 0, y: 0, width: 100, height: 80 }] }),
        ),
      FRAME_CLIP_KEY,
    )
    /* the canvas below the frame, clear of the floating panels */
    await page.mouse.click(frame.x + 20, frame.bottom + 60, { button: 'right' })
    await page.waitForSelector('[role="menu"]')
    const paste = await page.$$eval('[role="menuitem"]', (items) =>
      items.filter((item) => item.textContent?.startsWith('Paste')).map((item) => item.hasAttribute('data-disabled')),
    )
    expect(paste).toEqual([false])
  })
})
