import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import sharp from 'sharp'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { Canvas, Frame } from '../shared/types'

declare const window: typeof globalThis.window & { rulersHarness: Harness }

type Harness = {
  seed: (canvas: Canvas) => void
  viewport: (viewport: { x: number; y: number; zoom: number }) => void
}

/**
 * The edge where a frame's design meets the canvas. The frame's document is
 * its own layer, scaled by the canvas zoom and antialiased at its edge; white
 * painted by the page behind it, to the edge, showed through as a light 1px
 * line between a dark design and the dark canvas at many zooms.
 */

const frame = (id: string, name: string, x: number, html: string): Frame => ({
  id,
  canvasId: 'c',
  pageId: 'first',
  name,
  x,
  y: 0,
  width: 1440,
  height: 1024,
  html,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
})

const DARK = frame(
  'dark',
  'Dark design',
  1560,
  '<!doctype html><html><body style="margin:0;height:100vh;background:#0b1530"></body></html>',
)
/* no background of its own: it must still sit on white */
const PLAIN = frame('plain', 'Plain design', 3200, '<!doctype html><html><body><p>No background</p></body></html>')

/* zooms where the line showed before the fix, at 1 device pixel per CSS
   pixel, each with the camera at a few sub-pixel offsets: the line shows where
   the frame's edge falls between device pixels */
const ZOOMS = [0.1, 0.11, 0.13, 0.18, 0.2, 0.24, 0.29]
const OFFSETS = [0.13, 0.37, 0.62, 0.88]

describe.skipIf(!findBrowserPath())('frame edge', { timeout: 60_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  const iframeBox = (name: string) =>
    page.$eval(`iframe[title="${name}"]`, (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })

  /** a screenshot's pixels, as brightness (mean of R, G, B) per pixel. Cropped here because Puppeteer's `clip`
   *  disturbs the page: it can shrink it to the clip, which parks the frames, or lose the picture a zoom holds. */
  async function grab(clip: { x: number; y: number; width: number; height: number }) {
    const { data, info } = await sharp(await page.screenshot({ type: 'png' }))
      .extract({ left: clip.x, top: clip.y, width: clip.width, height: clip.height })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const at = (x: number, y: number) => {
      const i = (y * info.width + x) * 3
      return (data[i]! + data[i + 1]! + data[i + 2]!) / 3
    }
    return { at, width: info.width, height: info.height }
  }

  async function settle(zoom: number, offset = 0) {
    /* The layout zoom follows 250ms after the camera stops, but below 100% it stays at 1
       (layoutZoomFor clamps it), so at these zooms there is nothing to wait for but the
       moved world being painted. A zoom of 100% or more would need that wait back. */
    expect(zoom).toBeLessThan(1)
    await page.evaluate((viewport) => window.rulersHarness.viewport(viewport), {
      x: 300 - 1560 * zoom + offset,
      y: 80,
      zoom,
    })
    await page.evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))))
  }

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 1 })
    await page.goto(fixtureUrl('rulers.html'))
    await page.waitForFunction(() => !!window.rulersHarness)
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.evaluate(
      (frames) =>
        window.rulersHarness.seed({
          id: 'c',
          name: 'Edges',
          frames,
          pages: [{ id: 'first', name: 'Main' }],
          createdAt: 0,
          updatedAt: 0,
        }),
      [DARK, PLAIN],
    )
    await page.waitForSelector('iframe[title="Dark design"]')
    await settle(0.2)
    await pageOpened(page)
    /* the designs have rendered once the dark frame's middle is dark */
    for (let i = 0; i < 50; i++) {
      const box = await iframeBox(DARK.name)
      const { at } = await grab({
        x: Math.round(box.x + box.width / 2),
        y: Math.round(box.y + box.height / 2),
        width: 1,
        height: 1,
      })
      if (at(0, 0) < 60) break
      await new Promise((r) => setTimeout(r, 100))
    }
  }, 120_000)

  it('shows no line lighter than both the canvas and the design along the edge', async () => {
    const worst: Record<string, number> = {}
    for (const zoom of ZOOMS)
      for (const offset of OFFSETS) {
        await settle(zoom, offset)
        const box = await iframeBox(DARK.name)
        const band = await grab({
          x: Math.floor(box.x) - 4,
          y: Math.round(box.y) + 10,
          width: 8,
          height: Math.round(box.height) - 20,
        })
        let max = 0
        for (let y = 0; y < band.height; y++)
          for (let x = 2; x < band.width - 2; x++)
            max = Math.max(max, band.at(x, y) - Math.max(band.at(x - 2, y), band.at(x + 2, y)))
        worst[`${Math.round(zoom * 100)}% +${offset}`] = Math.round(max)
      }
    /* antialiasing alone stays well under this; the line was 40-110 brighter */
    expect(Object.entries(worst).filter(([, excess]) => excess > 25)).toEqual([])
  })

  it('keeps a design without a background on white', async () => {
    await settle(0.2)
    const box = await iframeBox(PLAIN.name)
    const { at } = await grab({
      x: Math.round(box.x + box.width * 0.7),
      y: Math.round(box.y + box.height * 0.7),
      width: 1,
      height: 1,
    })
    expect(at(0, 0)).toBe(255)
  })

  it('sharpens the visible frame without scoped transition support', async () => {
    await page.evaluate((x) => {
      Object.defineProperty(document.querySelector('.stage'), 'startViewTransition', { value: undefined })
      window.rulersHarness.viewport({ x: 100 - x * 1.25, y: 40, zoom: 1.25 })
    }, DARK.x)
    await page.waitForFunction(
      () => document.querySelector<HTMLIFrameElement>('iframe[title="Dark design"]')?.style.zoom === '2',
    )
    const plain = await page.$eval('iframe[title="Plain design"]', (el) => ({
      inWorld: !!el.closest('.world'),
      density: Number(el.style.zoom || 1),
    }))
    expect(plain).toEqual({ inWorld: false, density: 1 })
  })

  it('shows the whole design under the live document on a jump from 1600% to 8%', async () => {
    await page.evaluate((x) => window.rulersHarness.viewport({ x: 100 - x * 16, y: 40, zoom: 16 }), DARK.x)
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('iframe[title="Dark design"]')?.style.zoom === '16' &&
        !document.querySelector('.stage')!.matches(':active-view-transition'),
    )
    // Simulate the missing tiles in an out-of-process iframe. The bottom
    // right of this frame was far outside the viewport at 1600%.
    const hide = await page.addStyleTag({ content: '.world iframe[title="Dark design"] { opacity: 0 }' })
    await settle(0.08)
    const selector = '[data-frame-home="dark"] > canvas'
    const preview = await page.$eval(selector, (canvas) => ({
      width: canvas.width,
      behind: canvas.nextElementSibling?.tagName,
      interactive: getComputedStyle(canvas).pointerEvents,
    }))
    expect(preview).toEqual({ width: 768, behind: 'IFRAME', interactive: 'none' })
    const pixel = await grab({ x: 395, y: 145, width: 1, height: 1 })
    expect(pixel.at(0, 0)).toBeLessThan(60)
    await hide.evaluate((style) => style.remove())
    await page.waitForSelector(selector, { hidden: true, timeout: 5000 })
    expect(await page.$(selector)).toBeNull()
  })

  for (const density of [1, 2]) {
    it(`holds the last complete frame while switching to ${density}× and releases it on a pan`, async (ctx) => {
      if (!(await page.evaluate(() => 'startViewTransition' in document.body))) ctx.skip()
      const viewport = { x: 100 - DARK.x * 1.25, y: 40, zoom: 1.25 }
      if (density === 1) {
        await page.evaluate((vp) => window.rulersHarness.viewport(vp), viewport)
        await page.waitForFunction(
          () =>
            document.querySelector<HTMLIFrameElement>('iframe[title="Dark design"]')?.style.zoom === '2' &&
            !document.querySelector('.stage')!.matches(':active-view-transition'),
        )
        viewport.zoom = 0.9
        viewport.x = 100 - DARK.x * viewport.zoom
      }
      /* Puppeteer normally runs sandboxed iframes in process. Simulate the white
       gap before an out-of-process iframe paints at the new scale, and stretch the hold
       so that sampling it does not depend on the speed of the test runner. */
      await page.addStyleTag({
        content: `
        .world iframe[style*="zoom: ${density};"] { visibility: hidden }
        .stage::view-transition-group(*) { animation-duration: 30s !important }
      `,
      })
      await page.evaluate((vp) => window.rulersHarness.viewport(vp), viewport)
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector('iframe[title="Dark design"]')!).visibility === 'hidden',
      )
      const sample = async () => (await grab({ x: 800, y: 500, width: 1, height: 1 })).at(0, 0)
      expect(await sample()).toBeLessThan(60)
      expect(await page.evaluate(() => !!document.elementFromPoint(800, 500)?.closest('[data-frame-surface]'))).toBe(
        true,
      )
      await page.evaluate((vp) => window.rulersHarness.viewport(vp), { ...viewport, x: viewport.x + 10 })
      await expect.poll(sample).toBe(255)
    })
  }
})
