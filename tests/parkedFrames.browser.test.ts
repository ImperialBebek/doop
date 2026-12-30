import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { pageOpened } from './canvasPageFixture'
import { MAX_ZOOM } from '../src/lib/layoutZoom'
import type { ElementComment, Frame } from '../shared/types'

/* A frame far off screen is parked (useParkedFrames): its iframe waits outside the world the camera moves, laid out
   at its own size, and comes back as it was, never reloaded. */

const frame = (id: string, x: number, pageId = 'first'): Frame => ({
  id,
  canvasId: 'c',
  pageId,
  name: id,
  x,
  y: 0,
  width: 600,
  height: 400,
  /* the script measures the page once, as a chart sizing itself from its box would */
  html: `<body style="margin:0"><div data-doop-id="aaaaaa" style="position:absolute;left:100px;top:50px;width:200px;height:100px">Target</div><output></output><script>document.querySelector('output').textContent = String(document.body.clientWidth)</script></body>`,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
})

/* where the far frame's pin is saved: on its element, which the frame measures at (100, 50) */
const COMMENT: ElementComment = {
  id: 'pin',
  canvasId: 'c',
  frameId: 'far',
  elementId: 'aaaaaa',
  snippet: '',
  text: 'Here',
  from: 'Tester',
  at: 0,
  x: 145,
  y: 87,
  elementOrigin: { x: 100, y: 50 },
}

const PIN_BUTTON = 'button[aria-label="Tester: Here"]'

const PAGES = [
  { id: 'first', name: 'Main' },
  { id: 'second', name: 'Other' },
]

describe.skipIf(!findBrowserPath())('frames far off screen', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  const errors: string[] = []

  /* the room's canvas, as it arrives and as it changes */
  const seed = (frames: Frame[]) =>
    page.evaluate(
      (frames, pages) => {
        window.rulersHarness.seed({ id: 'c', name: 'Far', frames, pages, createdAt: 0, updatedAt: 0 })
      },
      frames,
      PAGES,
    )

  async function open(beforeLoad?: () => void) {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => errors.push(String(err)))
    if (beforeLoad) await page.evaluateOnNewDocument(beforeLoad)
    await page.setViewport({ width: 1200, height: 800 })
    await page.goto(fixtureUrl('rulers.html'))
    await page.waitForFunction(() => !!window.rulersHarness)
    await seed([frame('near', 0)])
    await page.evaluate((comment) => window.rulersHarness.comments([comment]), COMMENT)
    await page.waitForSelector('iframe[title="near"]')
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1 }))
    /* the stage is 1200 wide: `far` arrives more than two stages to the right, parked before it is ever placed */
    await seed([frame('near', 0), frame('far', 4000)])
    await page.waitForSelector('iframe[title="far"]')
    await pageOpened(page)
  }

  beforeEach(async () => {
    await open()
  })

  afterAll(() => {
    expect(errors).toEqual([])
  })

  /** whether the frame's iframe is out of its box, in the park */
  const parked = (id: string) =>
    page.evaluate((id) => {
      const iframe = document.querySelector(`iframe[title="${id}"]`)
      if (!iframe) throw new Error(`no iframe for ${id}`)
      return !document.querySelector(`[data-frame-home="${id}"]`)!.contains(iframe)
    }, id)
  /** whether the frame's box, on the canvas, is drawn */
  const boxShown = (id: string) =>
    page.$eval(
      `[data-frame-home="${id}"]`,
      (home) => getComputedStyle(home.closest('[data-frame-box]')!).display !== 'none',
    )
  const doc = async (id: string) => (await (await page.$(`iframe[title="${id}"]`))!.contentFrame())!
  const output = async (id: string) => (await doc(id)).$eval('output', (el) => el.textContent)
  const pin = () =>
    page.$eval(`[data-comment-pin]:has(> ${PIN_BUTTON})`, (el) => {
      const style = (el as HTMLElement).style
      return { x: parseFloat(style.left), y: parseFloat(style.top) }
    })

  it('sharpens the newly visible frame and resets the parked frame to base density', async () => {
    const density = async (id: string) => (await doc(id)).evaluate(() => devicePixelRatio)
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1.25 }))
    await expect.poll(() => density('near')).toBe(2)
    expect(await density('far')).toBe(1)
    expect(await page.$('[data-doop-park] iframe[title="far"]')).toBeTruthy()
    await page.evaluate(() => window.rulersHarness.viewport({ x: -4960, y: 40, zoom: 1.25 }))
    await expect.poll(() => density('far')).toBe(2)
    expect(await parked('near')).toBe(true)
    await page.evaluate(() => window.rulersHarness.viewport({ x: -3900, y: 40, zoom: 1 }))
    await expect.poll(() => density('far')).toBe(1)
    expect(await density('near')).toBe(1)
  })

  it('sharpens at 1600% while offscreen frames keep updating', async () => {
    const changes = await page.evaluate(
      (near, far, pages) => {
        window.rulersHarness.viewport({ x: 40, y: 40, zoom: 16 })
        let revision = 0
        return window.setInterval(() => {
          window.rulersHarness.seed({
            id: 'c',
            name: 'Far',
            pages,
            createdAt: 0,
            updatedAt: ++revision,
            frames: [near, { ...far, name: 'Update ' + revision, updatedAt: revision }],
          })
        }, 32)
      },
      frame('near', 0),
      frame('far', 4000),
      PAGES,
    )
    try {
      await page.waitForFunction(
        () => document.querySelector<HTMLIFrameElement>('iframe[title="near"]')?.style.zoom === '16',
        { timeout: 2000 },
      )
    } finally {
      await page.evaluate((timer) => clearInterval(timer), changes)
    }
    await expect.poll(async () => (await doc('near')).evaluate(() => devicePixelRatio)).toBe(16)
  })

  it('sharpens directly when the visible frame cannot acknowledge the zoom', async () => {
    await open(() => {
      window.addEventListener('message', (event) => {
        if (event.data?.type === 'doop:zoom-ready-result') event.stopImmediatePropagation()
      })
    })
    await page.evaluate(() => {
      // Exercise the readiness check even in browsers without scoped transitions.
      Object.defineProperty(document.querySelector('.stage'), 'startViewTransition', {
        value: () => {
          throw new Error('cannot capture a frame that has not replied')
        },
      })
      window.rulersHarness.viewport({ x: 40, y: 40, zoom: 16 })
    })
    await page.waitForFunction(
      () => document.querySelector<HTMLIFrameElement>('iframe[title="near"]')?.style.zoom === '16',
      { timeout: 2000 },
    )
  })

  it('sharpens at the zoom limit even while wheel events keep arriving', async () => {
    const near = await doc('near')
    await near.waitForSelector('[data-doop-id="aaaaaa"]')
    // Keep the text at (100, 50) on screen as we hit the limit.
    await page.evaluate(
      (zoom) => window.rulersHarness.viewport({ x: 100 - 100 * zoom, y: 80 - 50 * zoom, zoom }),
      MAX_ZOOM,
    )
    await page.waitForFunction(
      (zoom) => {
        document
          .querySelector('.stage')!
          .dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -40, clientX: 100, clientY: 120 }))
        return Number(document.querySelector<HTMLIFrameElement>('iframe[title="near"]')!.style.zoom) === zoom
      },
      { timeout: 3000 },
      MAX_ZOOM,
    )
    await near.waitForFunction((zoom) => devicePixelRatio === zoom, {}, MAX_ZOOM)
    expect(await near.evaluate(() => [innerWidth, innerHeight])).toEqual([600, 400])
    expect(await parked('far')).toBe(true)
  })

  it('parks a far frame laid out at its size, and brings it back with the same document', async () => {
    expect(await parked('near')).toBe(false)
    expect(await parked('far')).toBe(true)
    expect(await boxShown('far')).toBe(false)
    /* laid out while parked: its script measured the page, and its pin is on its element */
    await expect.poll(() => output('far')).toBe('600')
    await expect.poll(pin).toEqual({ x: 145, y: 87 })
    /* a document loaded again would fire its iframe's load event */
    await page.evaluate(() => {
      const win = window as unknown as { farLoads: number }
      win.farLoads = 0
      document.querySelector('iframe[title="far"]')!.addEventListener('load', () => (win.farLoads += 1))
    })

    /* onto `far`, which puts `near` more than a stage off to the left */
    await page.evaluate(() => window.rulersHarness.viewport({ x: -3900, y: 40, zoom: 1 }))
    expect(await parked('far')).toBe(false)
    expect(await boxShown('far')).toBe(true)
    expect(await parked('near')).toBe(true)
    expect(await pin()).toEqual({ x: 145, y: 87 })
    expect(await output('far')).toBe('600')
    expect(await page.evaluate(() => (window as unknown as { farLoads: number }).farLoads)).toBe(0)
  })

  it('keeps the document in the viewport until the frame reaches the stage, even when its title is near', async () => {
    /* This is the geometry that keeps Chrome from discarding an offscreen iframe's paint.
       Check the actual intersection, including the clip, without depending on GPU timing. */
    const intersection = () =>
      page.$eval(
        'iframe[title="far"]',
        (iframe) =>
          new Promise<number>((resolve) => {
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect()
              resolve(entry!.intersectionRect.width * entry!.intersectionRect.height)
            })
            observer.observe(iframe)
          }),
      )
    expect(await intersection()).toBe(1)
    const park = await page.$eval('[data-doop-park]', (el) => ({
      opacity: getComputedStyle(el).opacity,
      inert: (el as HTMLElement).inert,
    }))
    expect(park).toEqual({ opacity: '0', inert: true })

    // The frame starts 50px to the right of the stage. Its controls can already show.
    await page.evaluate(() => window.rulersHarness.viewport({ x: -2750, y: 40, zoom: 1 }))
    expect(await boxShown('far')).toBe(true)
    expect(await parked('far')).toBe(true)
    expect(await intersection()).toBe(1)

    // Its first 50px are now on screen.
    await page.evaluate(() => window.rulersHarness.viewport({ x: -2850, y: 40, zoom: 1 }))
    expect(await parked('far')).toBe(false)
    expect(await intersection()).toBe(50 * 400)
  })

  it('returns from 1600% to the overview without waiting for the settle timer or reloading either document', async () => {
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 16 }))
    await page.waitForFunction(
      () => document.querySelector<HTMLIFrameElement>('iframe[title="near"]')?.style.zoom === '16',
    )
    const near = await (await doc('near')).evaluateHandle(() => document)
    const far = await (await doc('far')).evaluateHandle(() => document)
    const result = await page.evaluate(() => {
      window.rulersHarness.viewport({ x: 40, y: 40, zoom: 0.08 })
      return [...document.querySelectorAll<HTMLIFrameElement>('[data-frame-home] > iframe')].map((frame) => ({
        name: frame.title,
        density: Number(frame.style.zoom || 1),
        transform: frame.style.transform,
      }))
    })
    expect(result.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'far', density: 1, transform: '' },
      { name: 'near', density: 1, transform: '' },
    ])
    expect(await near.evaluate((original) => original === document)).toBe(true)
    expect(await far.evaluate((original) => original === document)).toBe(true)
  })

  it('drops the zoom preview as soon as an edit replaces the document', async () => {
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 16 }))
    await page.waitForFunction(
      () => document.querySelector<HTMLIFrameElement>('iframe[title="near"]')?.style.zoom === '16',
    )
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 0.08 }))
    const selector = '[data-frame-home="near"] > canvas'
    expect(await page.$(selector)).toBeTruthy()
    await seed([{ ...frame('near', 0), html: '<body>Edited</body>' }, frame('far', 4000)])
    await page.waitForSelector(selector, { hidden: true, timeout: 1000 })
    expect(await page.$(selector)).toBeNull()
  })

  it("keeps an open comment thread on its pin while the pin's frame is parked", async () => {
    await page.evaluate(() => window.rulersHarness.viewport({ x: -3900, y: 40, zoom: 1 }))
    await page.click(PIN_BUTTON)
    const anchor = () =>
      page.$eval('[data-comment-thread-anchor]', (el) => ({
        x: parseFloat((el as HTMLElement).style.left),
        y: parseFloat((el as HTMLElement).style.top),
      }))
    await page.waitForSelector('[data-comment-thread-anchor]')
    const before = await anchor()
    /* away: `far` parks, and the thread follows the camera, 3940px to the right */
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1 }))
    expect(await parked('far')).toBe(true)
    /* any canvas change measures the pin again: one with no box must not move the thread */
    await seed([{ ...frame('near', 0), name: 'renamed', updatedAt: 1 }, frame('far', 4000)])
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    expect(await anchor()).toEqual({ x: before.x + 3940, y: before.y })
    /* back: measured again on the pin */
    await page.evaluate(() => window.rulersHarness.viewport({ x: -3900, y: 40, zoom: 1 }))
    await expect.poll(anchor).toEqual(before)
  })

  it('shows an edit to a parked frame at once, laid out', async () => {
    const edited = {
      ...frame('far', 4000),
      html: `<body style="margin:0"><output></output><script>document.querySelector('output').textContent = 'edited ' + document.body.clientWidth</script></body>`,
      updatedAt: 1,
    }
    await seed([frame('near', 0), edited])
    await expect.poll(() => output('far')).toBe('edited 600')
    expect(await parked('far')).toBe(true)
  })

  it('shows every version of a stream into a parked frame, ending on the last', async () => {
    const version = (n: number) => ({
      ...frame('far', 4000),
      html: `<body style="margin:0"><output>v${n}</output></body>`,
      updatedAt: n,
    })
    for (let n = 1; n <= 4; n++) {
      await seed([frame('near', 0), version(n)])
      await expect.poll(() => output('far')).toBe(`v${n}`)
    }
    expect(await parked('far')).toBe(true)
  })

  it('answers a layer picked in a parked frame from its document', async () => {
    await page.evaluate(() => window.rulersHarness.pick('far', '[data-doop-id="aaaaaa"]'))
    await expect
      .poll(() => page.evaluate(() => window.rulersHarness.picked()))
      .toEqual({ frameId: 'far', selector: 'body:nth-of-type(1) > div:nth-of-type(1)' })
  })

  it('removes a parked frame that is deleted, and keeps no iframe of it', async () => {
    await seed([frame('near', 0)])
    await page.waitForFunction(() => !document.querySelector('iframe[title="far"]'))
    expect(await page.$$eval('iframe', (frames) => frames.length)).toBe(1)
  })

  it("drops the parked frames of the page left, and parks the next page's far frames", async () => {
    await seed([frame('near', 0), frame('far', 4000), frame('there', 0, 'second'), frame('away', 4000, 'second')])
    await page.evaluate(() => window.rulersHarness.page('second'))
    await page.waitForSelector('iframe[title="away"]')
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1 }))
    expect(await page.$$eval('iframe', (frames) => frames.map((f) => f.title).sort())).toEqual(['away', 'there'])
    expect(await parked('there')).toBe(false)
    expect(await parked('away')).toBe(true)
  })

  it('keeps Tab out of parked frames', async () => {
    /* every stop of the Tab order, from the top of the page round to it again */
    const stops: (string | null)[] = []
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab')
      stops.push(await page.evaluate(() => document.activeElement?.getAttribute('title') ?? null))
    }
    expect(stops).toContain('near')
    expect(stops).not.toContain('far')
  })

  it('sharpens a frame revealed by a resize even without moveBefore', async () => {
    await open(() => {
      delete (Element.prototype as { moveBefore?: unknown }).moveBefore
    })
    const frames = [frame('near', 0), frame('far', 700)]
    await seed(frames)
    const camera = { x: 40, y: 40, zoom: 2 }
    await page.evaluate((vp) => window.rulersHarness.viewport(vp), camera)
    const density = async (id: string) => (await doc(id)).evaluate(() => devicePixelRatio)
    await expect.poll(() => density('near')).toBe(2)
    expect(await density('far')).toBe(1)
    // Arriving while zoomed in must not sharpen a document outside the stage.
    await seed([...frames, frame('late', 750)])
    await page.waitForSelector('iframe[title="late"]')
    await (await doc('late')).waitForSelector('output')
    expect(await density('late')).toBe(1)

    // The frames start at x = 1440 and 1540. Only the viewport width changes.
    await page.setViewport({ width: 1600, height: 800 })
    await expect.poll(() => density('far')).toBe(2)
    await expect.poll(() => density('late')).toBe(2)
    expect(await page.evaluate(() => window.rulersHarness.state().viewport)).toEqual(camera)
  })

  it('releases deep zoom immediately even where the browser cannot park frames', async () => {
    await open(() => {
      delete (Element.prototype as { moveBefore?: unknown }).moveBefore
    })
    expect(await parked('far')).toBe(false)
    expect(await boxShown('far')).toBe(true)
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 16 }))
    await page.waitForFunction(
      () => document.querySelector<HTMLIFrameElement>('iframe[title="near"]')?.style.zoom === '16',
    )
    const density = await page.evaluate(() => {
      window.rulersHarness.viewport({ x: 40, y: 40, zoom: 0.08 })
      return document.querySelector<HTMLIFrameElement>('iframe[title="near"]')!.style.zoom
    })
    expect(density).toBe('1')
  })
})
