import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { nextFrames, pagePerTest, waitForFrameZoom } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

const doc = (body: string) => `<!doctype html><html><head><style>
  body { margin: 0; font-family: sans-serif }
  h1 { position: absolute; left: 40px; top: 40px; width: 220px; height: 40px; margin: 0 }
</style></head><body>${body}</body></html>`

const FIELD = 'textarea[aria-label="Ask the Doop Agent"]'
const ELEMENT_CHIP = '[aria-label="Remove element scope"]'
const FRAME_CHIP = '[aria-label="Remove frame scope"]'

/* With a layer picked, the composer's scope chip names it from the frame's layer tree, a parse of the frame's
   whole HTML. It reads the picked frame alone (.context/CODESTYLE.md#react-and-the-store): a peer dragging
   another frame, or an agent streaming into one, changes the canvas's frames many times a second, and each
   change used to render the composer and parse the picked frame again. */
describe.skipIf(!findBrowserPath())('the composer while other frames change', () => {
  const pages = pagePerTest()
  let page: Page
  const HERO = {
    ...canvasFrame({ id: 'hero', name: 'Hero', x: 0, y: 0, width: 300, height: 200 }),
    html: doc("<h1>You're in.</h1>"),
  }
  const OTHER = { ...canvasFrame({ id: 'other', name: 'Other', x: 400, y: 0, width: 300, height: 200 }) }

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1600, height: 1000 })
    await countRenders(page, { PromptBar: FIELD })
    await openCanvasPage(page, [HERO, OTHER])
    await page.waitForSelector(FIELD)
    /* a click made while the frames are being sharpened hits the stage instead */
    await waitForFrameZoom(page, 2)
  })

  /** the name the scope chip shows, beside its remove button */
  const chipLabel = (chip: string) =>
    page.$eval(chip, (button) => button.previousElementSibling?.textContent ?? '').catch(() => null)

  /** click the heading in Hero, the frame whose title reads "Hero" */
  async function pickHeading() {
    const h1 = await page.evaluate(() => {
      let frame = [...document.querySelectorAll('[data-frame-title]')].find((t) => t.textContent?.includes('Hero'))
      while (frame && !frame.querySelector('[data-frame-surface]')) frame = frame.parentElement ?? undefined
      const surface = frame!.querySelector('[data-frame-surface]')!
      const r = surface.getBoundingClientRect()
      const scale = r.width / (surface as HTMLElement).offsetWidth
      return { x: r.left + 150 * scale, y: r.top + 60 * scale }
    })
    await page.mouse.click(h1.x, h1.y)
    await expect.poll(() => chipLabel(ELEMENT_CHIP)).toBe("You're in.")
  }

  async function changeOther(patches: { x?: number; html?: string }[]) {
    for (const patch of patches) {
      await page.evaluate((patch) => window.canvasPageHarness.patchFrame('other', patch), patch)
      await nextFrames(page)
    }
  }

  it('renders no composer while a peer drags another frame', async () => {
    await pickHeading()
    await resetRenderCounts(page)
    await changeOther(Array.from({ length: 10 }, (_, step) => ({ x: 400 + step * 10 })))
    expect(await renderCount(page, 'PromptBar')).toBe(0)
  })

  it('renders no composer while an agent streams into another frame', async () => {
    await pickHeading()
    await resetRenderCounts(page)
    let body = ''
    await changeOther(Array.from({ length: 10 }, (_, chunk) => ({ html: doc((body += `<p>Chunk ${chunk}</p>`)) })))
    expect(await renderCount(page, 'PromptBar')).toBe(0)
  })

  it('still names the picked layer anew when its own frame changes', async () => {
    await pickHeading()
    await page.evaluate((html) => window.canvasPageHarness.patchFrame('hero', { html }), doc('<h1>Welcome back.</h1>'))
    await expect.poll(() => chipLabel(ELEMENT_CHIP)).toBe('Welcome back.')
  })

  it('still names the picked frame anew when it is renamed', async () => {
    const title = await page.waitForSelector('::-p-xpath(//*[@data-frame-title][contains(., "Hero")])')
    await title!.click()
    await expect.poll(() => chipLabel(FRAME_CHIP)).toBe('Hero')
    await page.evaluate(() => window.canvasPageHarness.patchFrame('hero', { name: 'Landing' }))
    await expect.poll(() => chipLabel(FRAME_CHIP)).toBe('Landing')
  })
})
