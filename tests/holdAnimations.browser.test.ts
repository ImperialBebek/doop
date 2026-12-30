import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Frame as PageFrame, Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { Frame } from '../shared/types'

/* While the canvas zooms, a frame's animations hold still (useHoldAnimationsWhileZooming, the runtime's hold.ts)
   and go on from where they stopped once the zoom rests: a CSS animation, a script's Web Animation and an SVG's
   own <animate>. */

const FRAME: Frame = {
  id: 'f',
  canvasId: 'c',
  pageId: 'first',
  name: 'Animated',
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html: `<style>
      #spin { width: 40px; height: 40px; background: #0177d3; animation: spin 8s linear infinite }
      #spin.still { animation-play-state: paused }
      @keyframes spin { to { transform: rotate(360deg) } }
    </style>
    <body>
      <div id="spin"></div>
      <div id="fade" style="width:40px;height:40px;background:#111"></div>
      <svg width="80" height="40"><circle r="5" cx="10" cy="20"><animate attributeName="cx" from="10" to="70" dur="8s" repeatCount="indefinite" /></circle></svg>
      <script>document.getElementById('fade').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 8000, iterations: Infinity })</script>
    </body>`,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}

interface Clocks {
  /** each animation's speed, CSS first */
  rates: number[]
  /** the CSS animation's time, ms */
  css: number
  svgPaused: boolean
}

describe.skipIf(!findBrowserPath())('animations while the canvas zooms', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  let doc: PageFrame
  const errors: string[] = []

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => errors.push(String(err)))
    await page.setViewport({ width: 1200, height: 800 })
    await page.goto(fixtureUrl('rulers.html'))
    await page.waitForFunction(() => !!window.rulersHarness)
    await seed([FRAME])
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1 }))
    doc = await mounted('Animated')
    await pageOpened(page)
    /* the camera the canvas opened on has rested: nothing held */
    await expect.poll(() => clocks(doc), { timeout: 2_000 }).toMatchObject({ rates: [1, 1], svgPaused: false })
  })

  afterAll(() => {
    expect(errors).toEqual([])
  })

  const seed = (frames: Frame[]) =>
    page.evaluate((frames) => {
      window.rulersHarness.seed({
        id: 'c',
        name: 'Animated',
        frames,
        pages: [{ id: 'first', name: 'Main' }],
        createdAt: 0,
        updatedAt: 0,
      })
    }, frames)
  /** a frame's document, by the frame's name */
  const frameDoc = async (name: string) =>
    (await (await page.waitForSelector(`iframe[title="${name}"]`))!.contentFrame())!
  /** a frame's document, once its animations run */
  const mounted = async (name: string) => {
    const frame = await frameDoc(name)
    await frame.waitForFunction(() => document.getAnimations().length === 2)
    return frame
  }
  const clocks = (of: PageFrame) =>
    of.evaluate((): Clocks => {
      const animations = document.getAnimations()
      const css = animations.find((a) => a instanceof CSSAnimation)!
      return {
        rates: [css, ...animations.filter((a) => a !== css)].map((a) => a.playbackRate),
        css: Number(css.currentTime),
        svgPaused: document.querySelector('svg')!.animationsPaused(),
      }
    })
  const viewport = (zoom: number, x = 40) =>
    page.evaluate((vp) => window.rulersHarness.viewport(vp), { x, y: 40, zoom })
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  /* Keep the zoom moving in the browser, independent of how long the
     test process takes between two reads on a busy runner. */
  const startZoom = () =>
    page.evaluate(() => {
      let zoom = 0.8
      const timer = window.setInterval(
        () => window.rulersHarness.viewport({ x: 40, y: 40, zoom: (zoom -= 0.002) }),
        100,
      )
      return timer
    })

  it('holds every animation while the zoom changes and goes on from where it stopped', async () => {
    const timer = await startZoom()
    await expect.poll(() => clocks(doc)).toMatchObject({ rates: [0, 0], svgPaused: true })
    /* The compositor can still finish the pending speed change one frame later. */
    const stopped = await doc.evaluate(async () => {
      const css = document.getAnimations().find((a) => a instanceof CSSAnimation)!
      await css.ready
      return Number(css.currentTime)
    })
    await sleep(600)
    const held = await clocks(doc)
    expect(held).toMatchObject({ rates: [0, 0], svgPaused: true })
    expect(held.css).toBeCloseTo(stopped, 3)
    await page.evaluate((timer) => window.clearInterval(timer), timer)
    /* once it rests, on from the same spot: not ahead by the 600 ms it was held */
    await expect
      .poll(() => clocks(doc), { timeout: 2_000, interval: 20 })
      .toMatchObject({ rates: [1, 1], svgPaused: false })
    expect((await clocks(doc)).css - stopped).toBeLessThan(300)
  })

  it('holds a frame that mounts while the canvas zooms from the next zoom step', async () => {
    const timer = await startZoom()
    await expect.poll(() => clocks(doc)).toMatchObject({ rates: [0, 0] })
    await seed([FRAME, { ...FRAME, id: 'g', name: 'Late', x: 500 }])
    const late = await mounted('Late')
    await expect.poll(() => clocks(late)).toMatchObject({ rates: [0, 0], svgPaused: true })
    await page.evaluate((timer) => window.clearInterval(timer), timer)
    await expect.poll(() => clocks(late), { timeout: 2_000 }).toMatchObject({ rates: [1, 1], svgPaused: false })
  })

  it('tells only the frames that animate, since every message wakes a frame', async () => {
    const still: Frame = { ...FRAME, id: 's', name: 'Still', x: 500, html: '<body><p>Still</p></body>' }
    await seed([FRAME, still])
    const quiet = await frameDoc('Still')
    await quiet.waitForFunction(() => document.body.textContent === 'Still')
    await quiet.evaluate(() => {
      const heard: string[] = []
      Object.assign(window, { heard })
      window.addEventListener('message', (ev) => heard.push(String((ev.data as { type?: unknown })?.type)))
    })
    await viewport(0.8)
    await expect.poll(() => clocks(doc)).toMatchObject({ rates: [0, 0] })
    await expect.poll(() => clocks(doc), { timeout: 2_000 }).toMatchObject({ rates: [1, 1] })
    expect(await quiet.evaluate(() => (window as unknown as { heard: string[] }).heard)).not.toContain('doop:hold')
  })

  it('holds a frame whose only animation is an SVG <animate>, which no CSS animation announces', async () => {
    const svg: Frame = {
      ...FRAME,
      id: 'v',
      name: 'Svg',
      x: 500,
      html: '<body><svg width="80" height="40"><circle r="5" cx="10" cy="20"><animate attributeName="cx" from="10" to="70" dur="8s" repeatCount="indefinite" /></circle></svg></body>',
    }
    await seed([FRAME, svg])
    const only = await frameDoc('Svg')
    await only.waitForSelector('animate')
    const paused = () => only.evaluate(() => document.querySelector('svg')!.animationsPaused())
    await viewport(0.8)
    await expect.poll(paused).toBe(true)
    await expect.poll(paused, { timeout: 2_000 }).toBe(false)
  })

  it('holds nothing while the canvas pans', async () => {
    await viewport(1, -200)
    await sleep(200)
    expect(await clocks(doc)).toMatchObject({ rates: [1, 1], svgPaused: false })
  })

  it("leaves the design's own pausing working after a hold", async () => {
    await viewport(0.8)
    await expect.poll(() => clocks(doc)).toMatchObject({ rates: [0, 0] })
    await expect.poll(() => clocks(doc), { timeout: 2_000 }).toMatchObject({ rates: [1, 1] })
    /* a design that pauses its animation itself, as on hover */
    const state = await doc.evaluate(() => {
      document.getElementById('spin')!.classList.add('still')
      return document.getAnimations().find((a) => a instanceof CSSAnimation)!.playState
    })
    expect(state).toBe('paused')
  })

  it('holds nothing in prototype mode, whose designs are being played', async () => {
    await page.evaluate(() => window.rulersHarness.prototype(true))
    await viewport(0.8)
    await sleep(200)
    expect(await clocks(doc)).toMatchObject({ rates: [1, 1], svgPaused: false })
  })
})
