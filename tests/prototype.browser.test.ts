import { beforeEach, describe, expect, it } from 'vitest'
import type { Frame as PuppeteerFrame, Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, frameBarrier, nextFrames, pagePerTest } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { Canvas, ElementComment, Frame } from '../shared/types'
import type { SectionDestination } from '../shared/prototype'

type Message = { type?: string; on?: boolean; interaction?: { action?: string; target?: string } }
/* what tests/fixtures/prototype.html puts on window */
declare const window: typeof globalThis.window & {
  messages: Message[]
  fixtureReady: boolean
  playerClosed: boolean
  posted: { url: string; body: Record<string, unknown> }[]
  seed: (canvas: Canvas, loadedPageIds?: string[]) => void
  seedComments: (comments: ElementComment[]) => void
  play: (frameId: string) => void
  playSynced: (frameId: string, startSection?: SectionDestination) => void
  editFrame: (id: string, html: string) => void
  addRawFrame: () => void
  mountStage: (prototypeMode: boolean) => void
  selectFrame: (id: string | null) => void
  pickElement: (el: { frameId: string; selector: string } | null) => void
  setViewport: (viewport: { x: number; y: number; zoom: number }) => void
}

const doc = (body: string) =>
  `<!doctype html><html><head><style>*{margin:0}button{display:block;width:160px;height:60px}</style></head><body>${body}</body></html>`

const frame = (id: string, body: string, x = 0): Frame => ({
  id,
  canvasId: 'c',
  pageId: 'p',
  name: id.toUpperCase(),
  x,
  y: 0,
  width: 400,
  height: 300,
  html: doc(body),
  createdAt: 0,
  updatedAt: 1,
  updatedBy: 'Test',
})

const CANVAS: Canvas = {
  id: 'c',
  name: 'Prototype',
  pages: [{ id: 'p', name: 'Flow' }],
  frames: [
    frame(
      'home',
      `<button id="go" data-doop-on="click" data-doop-action="navigate:detail" data-doop-transition="push-left" data-doop-duration="120">Open</button>
       <button id="help" data-doop-on="click" data-doop-action="overlay:menu">Help</button>
       <p id="blank" style="height:100px">Nothing here</p>`,
    ),
    frame('detail', `<button id="back" data-doop-on="click" data-doop-action="back">Back</button>`, 500),
    frame('menu', `<button id="close" data-doop-on="click" data-doop-action="close-overlay">Close</button>`, 1000),
  ],
  createdAt: 0,
  updatedAt: 0,
}

/* the review-fix regressions: repeated screens in the browser history, press
   releases, press scrolls, overlay-first Escape and live delay edits */
const FLOW: Canvas = {
  ...CANVAS,
  frames: [
    frame(
      'home',
      `<button id="go" data-doop-on="click" data-doop-action="navigate:detail">Open</button>
       <button id="hold" data-doop-on="press" data-doop-action="navigate:detail" data-doop-transition="dissolve" data-doop-duration="3000">Hold</button>
       <button id="help" data-doop-on="click" data-doop-action="overlay:menu">Help</button>
 <button id="peek" data-doop-on="press" data-doop-action="overlay:menu">Peek</button>
       <button id="jump" data-doop-on="press" data-doop-action="scroll-to:#end" data-doop-transition="instant">Jump</button>
       <div style="height:2000px"></div><p id="end">End</p>`,
    ),
    frame(
      'detail',
      `<button id="again" data-doop-on="click" data-doop-action="navigate:home">Home again</button>`,
      500,
    ),
    frame(
      'menu',
      `<button id="close" data-doop-on="click" data-doop-action="close-overlay">Close</button>
       <div data-doop-on="key:Escape" data-doop-action="navigate:detail"></div>
       <div data-doop-on="key:Enter" data-doop-action="navigate:gone"></div>`,
      1000,
    ),
  ],
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/* The first load transforms the app through a cold Vite dev server, which can
   take longer than the default test timeout on CI. */
/* the player's control bar above the screens, in px */
const BAR = 40
/* the pager's strip under them, on a page with frames to step to */
const PAGER = 56

describe.skipIf(!findBrowserPath())('prototype player', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1000, height: 700 })
    await page.goto(fixtureUrl('prototype.html'))
    await page.waitForFunction(() => window.fixtureReady)
  })

  async function screen(frameId: string): Promise<PuppeteerFrame> {
    /* the iframe is in the page before its document is: wait for a live one */
    for (let attempt = 0; attempt < 40; attempt++) {
      const handle = await page.waitForSelector(`iframe[data-doop-proto-frame="${frameId}"]`)
      const content = await handle?.contentFrame()
      if (content && !content.detached && (await content.$('button').catch(() => null))) return content
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`screen ${frameId} never rendered`)
  }

  async function current() {
    return page.$eval('[data-proto-current]', (el) => el.textContent)
  }

  /* a trigger is live once the player has switched the frame's runtime on,
     a moment after the HTML lands — retry the click until it takes. The
     click is dispatched in the frame: the player scales its iframes, which
     puppeteer's point clicks do not map through */
  async function clickUntil(frame: PuppeteerFrame, selector: string, done: () => Promise<boolean>) {
    for (let attempt = 0; attempt < 20; attempt++) {
      await frame.$eval(selector, (el) => (el as HTMLElement).click())
      for (let wait = 0; wait < 5; wait++) {
        if (await done()) return
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    throw new Error(`clicking ${selector} never took effect`)
  }

  it('restarts at the original screen when a teammate ungroups the starting section', async () => {
    const section = { id: 'start', name: 'Start', x: 0, y: 0, width: 450, height: 350 }
    await page.evaluate(
      (canvas, section) => {
        window.seed({ ...canvas, pages: [{ id: 'p', name: 'Flow', sections: [section] }] })
        window.playSynced('home', { pageId: 'p', sectionId: section.id })
      },
      CANVAS,
      section,
    )
    await clickUntil(await screen('home'), '#go', async () => (await current()) === 'DETAIL')
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.click('[aria-label="Restart prototype"]')
    await expect.poll(current).toBe('HOME')
    expect(new URL(page.url()).search).toBe('?frame=home')
  })

  it('forgets a screen that finishes loading while Restart waits for the starting section', async () => {
    const section = { id: 'start', name: 'Start', x: 0, y: 0, width: 450, height: 350 }
    const other = { ...section, id: 'shop', name: 'Shop', width: 960 }
    const canvas: Canvas = {
      ...CANVAS,
      pages: [
        { id: 'p', name: 'Main', sections: [section] },
        { id: 'q', name: 'Store', sections: [other] },
      ],
      frames: [
        frame(
          'home',
          '<button id="go" data-doop-on="click" data-doop-action="navigate:detail">Show</button>' +
            '<button id="shop" data-doop-on="click" data-doop-action="section:q/shop">Shop</button>',
        ),
        { ...frame('first', '<button>First</button>'), pageId: 'q' },
        { ...frame('detail', '<button>Details</button>', 500), pageId: 'q' },
      ],
    }
    await page.evaluate((canvas) => {
      window.seed(canvas, ['p'])
      window.playSynced('home', { pageId: 'p', sectionId: 'start' })
    }, canvas)
    await clickUntil(await screen('home'), '#go', async () => (await current()) === 'DETAIL')
    await page.evaluate((canvas) => window.seed(canvas, []), canvas)
    await page.click('[aria-label="Restart prototype"]')
    await page.evaluate((canvas) => window.seed(canvas, ['q']), canvas)
    await page.waitForSelector('[data-proto-screen=detail][data-proto-role=still]')
    await page.evaluate((canvas) => window.seed(canvas, ['p', 'q']), canvas)
    await expect.poll(current).toBe('HOME')
    await clickUntil(await screen('home'), '#shop', async () => (await current()) !== 'HOME')
    expect(await current()).toBe('FIRST')
  })

  it('remembers nested section visits, preserves browser history and rechecks live membership', async () => {
    const parent = { id: 'parent', name: 'Browse', x: 450, y: -100, width: 1050, height: 500 }
    const child = { id: 'child', name: 'Product', x: 970, y: -50, width: 480, height: 400 }
    const canvas: Canvas = {
      ...CANVAS,
      pages: [{ id: 'p', name: 'Shop', sections: [parent, child] }],
      frames: [
        frame(
          'home',
          '<button id="parent" data-doop-on="click" data-doop-action="section:p/parent">Continue</button><button id="child" data-doop-on="click" data-doop-action="section:p/child">Product</button>',
        ),
        frame('first', '<button id="next" data-doop-on="click" data-doop-action="section:p/child">Next</button>', 500),
        frame('detail', '<button id="leave" data-doop-on="click" data-doop-action="navigate:home">Exit</button>', 1000),
      ],
    }
    await page.evaluate((canvas) => {
      window.seed(canvas)
      window.playSynced('home')
    }, canvas)
    async function go(from: string, selector: string, to: string) {
      await clickUntil(await screen(from), selector, async () => (await current()) === to.toUpperCase())
    }
    await go('home', '#parent', 'first')
    await go('first', '#next', 'detail')
    await go('detail', '#leave', 'home')
    await go('home', '#parent', 'detail')
    await page.evaluate(() => history.back())
    await expect.poll(current).toBe('HOME')
    await page.evaluate(() => history.forward())
    await expect.poll(current).toBe('DETAIL')
    await page.click('[aria-label="Restart prototype"]')
    await go('home', '#parent', 'first')
    await page.click('[data-proto-frame-menu]')
    await page.locator('[data-proto-section="section:p/child"]').click()
    await expect.poll(current).toBe('DETAIL')
    await go('detail', '#leave', 'home')
    await page.evaluate((canvas) => window.seed(canvas), {
      ...canvas,
      frames: canvas.frames.map((f) => (f.id === 'detail' ? { ...f, x: 1600 } : f)),
    })
    const depth = await page.evaluate(() => (history.state as { depth: number }).depth)
    await clickUntil(
      await screen('home'),
      '#child',
      async () => await page.evaluate(() => document.body.textContent?.includes('no visible screens') ?? false),
    )
    expect(await current()).toBe('HOME')
    expect(await page.evaluate(() => (history.state as { depth: number }).depth)).toBe(depth)
    await go('home', '#parent', 'first')
  })

  it('navigates on click, goes back, and opens and closes an overlay', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    const home = await screen('home')
    expect(await current()).toBe('HOME')

    await clickUntil(home, '#go', async () => (await current()) === 'DETAIL')
    const detail = await screen('detail')
    /* the push transition settles and the outgoing screen unmounts */
    await page.waitForFunction(() => !document.querySelector('iframe[data-doop-proto-frame="home"]'))
    expect(await page.$$('iframe[data-doop-proto-frame]')).toHaveLength(1)

    await clickUntil(detail, '#back', async () => (await current()) === 'HOME')
    await page.waitForFunction(() => !document.querySelector('iframe[data-doop-proto-frame="detail"]'))

    const back = await screen('home')
    await clickUntil(back, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
    const menu = await screen('menu')
    await clickUntil(menu, '#close', async () => !(await page.$('[data-proto-overlay="menu"]')))

    /* the scrim closes an overlay too */
    await clickUntil(back, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
    /* on the scrim, below the bar */
    await page.mouse.click(20, BAR + 20)
    await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
  })

  it('re-renders a frame edited live and flashes hotspots on a miss', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    const home = await screen('home')
    await page.evaluate(() =>
      window.editFrame(
        'home',
        '<!doctype html><html><head></head><body><button id="go" data-doop-on="click" data-doop-action="navigate:detail">Edited</button><p id="blank" style="height:100px">x</p></body></html>',
      ),
    )
    await home.waitForFunction(() => document.querySelector('#go')?.textContent === 'Edited')
    for (let attempt = 0; attempt < 20; attempt++) {
      await home.$eval('#blank', (el) => (el as HTMLElement).click())
      if (await home.$('[data-v-proto-flash]')) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(await home.$('#go[data-v-proto-flash]')).not.toBeNull()
  })

  it('keeps a restarted hotspot flash for its whole run', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    const home = await screen('home')
    /* a miss flashes once the runtime is in prototype mode; let that flash end */
    for (let attempt = 0; attempt < 20; attempt++) {
      await home.$eval('#blank', (el) => (el as HTMLElement).click())
      if (await home.$('[data-v-proto-flash]')) break
      await sleep(50)
    }
    await home.waitForFunction(() => !document.querySelector('[data-v-proto-flash]'), { timeout: 3000 })
    /* timed inside the frame, so no round trip stretches the gaps: the first
       miss's clear must not cut the second miss's flash short */
    const run = await home.evaluate(async () => {
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      const go = document.getElementById('go')!
      const alpha = () => Number(/rgba?\(([^)]+)\)/.exec(getComputedStyle(go).outlineColor)?.[1]?.split(',')[3] ?? 1)
      const blank = document.getElementById('blank')!
      blank.click()
      await wait(500)
      blank.click()
      await wait(100)
      const early = alpha()
      await wait(500)
      const late = alpha()
      await wait(200)
      return { early, late, lit: go.hasAttribute('data-v-proto-flash') }
    })
    expect(run.lit).toBe(true)
    /* and the ring fades over the run rather than holding until it is cleared */
    expect(run.late).toBeLessThan(run.early)
    await home.waitForFunction(() => !document.querySelector('[data-v-proto-flash]'), { timeout: 3000 })
  })

  it('sits below the app inset and rescales from its scaling menu', async () => {
    await page.evaluate(() => document.documentElement.style.setProperty('--app-inset', '40px'))
    /* the scaling pick is kept in storage, which the file's pages share */
    try {
      await page.evaluate((canvas) => window.seed(canvas), CANVAS)
      await page.evaluate(() => window.play('home'))
      await screen('home')
      expect(await page.$eval('[data-prototype-player]', (el) => el.getBoundingClientRect().top)).toBe(40)
      const width = () => page.$eval('[data-proto-screen="home"] > div', (el) => el.getBoundingClientRect().width)
      /* the screens get 1000 × 660 less the bar and the pager, room for the 400 × 300 frame
         nearly twice over, and Auto (the default) draws it at its design size, not larger */
      expect(await width()).toBe(400)
      /* the bar sits above the screens and the pager below, never over them */
      const box = (selector: string) =>
        page.$eval(selector, (el) => {
          const { top, bottom, height } = el.getBoundingClientRect()
          return { top, bottom, height }
        })
      const bar = await box('[data-proto-bar]')
      expect((await box('[data-proto-stage]')).top).toBe(bar.bottom)
      expect(bar).toMatchObject({ top: 40, height: BAR })
      const pager = await box('[data-proto-pager]')
      expect((await box('[data-proto-stage]')).bottom).toBe(pager.top)
      expect(pager).toMatchObject({ bottom: 700, height: PAGER })

      const widthBecomes = (px: number) =>
        page.waitForFunction(
          (want) => document.querySelector('[data-proto-screen="home"] > div')?.getBoundingClientRect().width === want,
          {},
          px,
        )
      const pick = async (label: string) => {
        await page.click('[aria-label="Scaling"]')
        await page.waitForSelector('[data-proto-menu]')
        await page.$$eval(
          '[data-proto-menu] [role="menuitemradio"]',
          (items, text) => (items.find((item) => item.textContent === text) as HTMLElement | undefined)?.click(),
          label,
        )
      }

      /* Fit width fills the player's width, enlarging the screen */
      await pick('Fit width')
      await widthBecomes(1000)

      await page.click('[aria-label="Scaling"]')
      await page.waitForSelector('[data-proto-menu]')
      /* the first item, Actual size, by keyboard */
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => !document.querySelector('[data-proto-menu]'))
      /* the menu's keys stayed with the menu: the player is still up */
      expect(await page.evaluate(() => window.playerClosed)).toBe(false)
      /* and the keys are the screen's again: a keyboard user is not left nowhere */
      await page.waitForFunction(() => document.activeElement?.matches('iframe[data-doop-proto-frame="home"]'))
      await widthBecomes(400)

      await pick('Responsive')
      await widthBecomes(1000)
    } finally {
      await page.evaluate(() => localStorage.removeItem('doop:proto-scaling'))
    }
  })

  it('cuts a long frame name short on a phone instead of running it under the buttons', async () => {
    const long: Canvas = {
      ...CANVAS,
      frames: CANVAS.frames.map((f) => (f.id === 'home' ? { ...f, name: 'A very long frame name '.repeat(4) } : f)),
    }
    await page.setViewport({ width: 320, height: 700 })
    await page.evaluate((canvas) => window.seed(canvas), long)
    await page.evaluate(() => window.play('home'))
    await screen('home')
    const edges = await page.evaluate(() => {
      /* the left group's last button: the name pushes it along */
      const left = document.querySelector('[aria-label="Restart prototype"]')!.getBoundingClientRect()
      const hotspots = document.querySelector('[aria-label="Show hotspots"]')!.getBoundingClientRect()
      return {
        leftEnd: left.right,
        buttonsLeft: hotspots.left,
        overflow: document.querySelector('[data-proto-bar]')!.scrollWidth,
      }
    })
    expect(edges.leftEnd).toBeLessThanOrEqual(edges.buttonsLeft)
    expect(edges.overflow).toBeLessThanOrEqual(320)
  })

  it('opens the scaling menu from the keyboard without driving the screen', async () => {
    const keyed: Canvas = {
      ...CANVAS,
      frames: CANVAS.frames.map((f) =>
        f.id === 'home'
          ? {
              ...f,
              html: f.html.replace(
                '</body>',
                '<div data-doop-on="key:ArrowDown" data-doop-action="navigate:detail"></div></body>',
              ),
            }
          : f,
      ),
    }
    await page.evaluate((canvas) => window.seed(canvas), keyed)
    await page.evaluate(() => window.play('home'))
    await screen('home')
    await page.focus('[aria-label="Scaling"]')
    await page.keyboard.press('ArrowDown')
    await page.waitForSelector('[data-proto-menu]')
    /* had the player offered the key to the screen, the screen's answer, and
       the navigation it asks for, would have reached the page by now */
    await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
    expect(await current()).toBe('HOME')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-proto-menu]'))
    expect(await page.evaluate(() => window.playerClosed)).toBe(false)
  })

  it('scrolls an oversized screen to its far corner, crops it under Fill and shrinks it under Fit', async () => {
    const big: Canvas = {
      ...CANVAS,
      frames: [{ ...frame('big', '<button>Big</button>'), width: 2000, height: 1400 }],
    }
    /* the screens' box (the player between its bar and its pager strip, kept
       even for this one-frame page), the screen's box,
       and how far its scroller can go */
    const measure = () =>
      page.$eval('[data-proto-screen="big"]', (scroller) => {
        const player = scroller.closest('[data-proto-stage]')!.getBoundingClientRect()
        scroller.scrollTo(scroller.scrollWidth, scroller.scrollHeight)
        const box = scroller.firstElementChild!.getBoundingClientRect()
        return {
          scrolled: scroller.scrollLeft > 0 || scroller.scrollTop > 0,
          right: box.right - player.right,
          bottom: box.bottom - player.bottom,
          left: box.left - player.left,
          top: box.top - player.top,
        }
      })
    const playAt = async (scaling: string) => {
      await page.evaluate((s) => localStorage.setItem('doop:proto-scaling', s), scaling)
      await page.evaluate(() => window.play('big'))
      await screen('big')
      return measure()
    }
    try {
      await page.evaluate((canvas) => window.seed(canvas), big)
      await page.setViewport({ width: 1000, height: 700 + BAR + PAGER })
      /* 2000 × 1400 at 1× in a 1000 × 700 player: scrolled to the far corner */
      expect(await playAt('actual')).toMatchObject({ scrolled: true, right: 0, bottom: 0 })
      /* at 0.5×: 1000 × 700 fills the width exactly, no room to scroll */
      expect(await playAt('fit-width')).toMatchObject({ right: 0, bottom: 0, left: 0, top: 0 })
      await page.setViewport({ width: 1000, height: 600 + BAR + PAGER })
      /* 1000 × 700 in 1000 × 600: scrolls down to the bottom edge */
      expect(await playAt('fit-width')).toMatchObject({ scrolled: true, bottom: 0, left: 0 })
      /* 0.5× covers 1000 × 600: 100px cropped, 50 each side, nothing to scroll */
      expect(await playAt('fill')).toEqual({ scrolled: false, right: 0, bottom: 50, left: 0, top: -50 })
      /* Fit shrinks it whole, letterboxed: at 600 / 1400 it is 857 × 600, 71 spare each side */
      const fit = await playAt('fit')
      expect(fit.scrolled).toBe(false)
      for (const [edge, want] of [
        ['top', 0],
        ['bottom', 0],
        ['left', 500 / 7],
        ['right', -500 / 7],
      ] as const)
        expect(fit[edge]).toBeCloseTo(want, 0)
    } finally {
      await page.evaluate(() => localStorage.removeItem('doop:proto-scaling'))
    }
  })

  it('fits a long page to the width under Auto, scrolls it, and starts each screen at its top', async () => {
    const page3000 = (id: string, x: number, body: string): Frame => ({
      ...frame(id, body, x),
      width: 800,
      height: 3000,
    })
    const long: Canvas = {
      ...CANVAS,
      frames: [
        page3000('long', 0, '<button>Top</button><div style="height:2900px"></div>'),
        page3000('next', 1000, '<button>Top</button>'),
      ],
    }
    await page.setViewport({ width: 1000, height: 600 + BAR + PAGER })
    await page.evaluate((canvas) => window.seed(canvas), long)
    await page.evaluate(() => window.play('long'))
    await screen('long')
    const scroller = (id: string) => `[data-proto-screen="${id}"]`
    const read = (id: string) =>
      page.$eval(scroller(id), (el) => {
        const box = el.firstElementChild!.getBoundingClientRect()
        return { width: box.width, height: box.height, top: el.scrollTop, room: el.scrollHeight - el.clientHeight }
      })
    /* 800 × 3000 in 1000 × 600: whole it would draw at a fifth; at its design
       width (never enlarged) it scrolls 2400px */
    const at = await read('long')
    expect(at).toMatchObject({ width: 800, height: 3000, top: 0 })
    expect(at.room).toBeGreaterThanOrEqual(2400)

    /* the wheel over the screen's document scrolls the page */
    const iframe = (await page.$('iframe[data-doop-proto-frame="long"]'))!
    const box = (await iframe.boundingBox())!
    await page.mouse.move(box.x + 400, BAR + 300)
    await page.mouse.wheel({ deltaY: 500 })
    await page.waitForFunction((sel) => document.querySelector(sel)!.scrollTop > 0, {}, scroller('long'))

    await page.$eval(scroller('long'), (el) => el.scrollTo(0, 1200))
    await page.click('[aria-label="Next frame"]')
    await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'NEXT')
    await screen('next')
    expect((await read('next')).top).toBe(0)

    /* Back lands where the page was left */
    await page.click('[aria-label="Back"]')
    await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'LONG')
    await screen('long')
    expect((await read('long')).top).toBe(1200)
  })

  it('anchors a menu to its trigger after scrolling a scaled long page in Auto', async () => {
    const trigger =
      '<button id="trigger" style="margin-top:1200px" data-doop-on="click" data-doop-action="overlay:menu" data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">Menu</button>'
    const canvas = {
      ...CANVAS,
      frames: [{ ...frame('long', trigger), width: 1250, height: 2500 }, frame('menu', '<button>Item</button>', 1500)],
    }
    await page.evaluate((canvas) => {
      window.seed(canvas)
      window.play('long')
    }, canvas)
    const long = await screen('long')
    const scrollTop = await page.$eval('[data-proto-screen="long"]', (el) => {
      el.scrollTo(0, 850)
      return el.scrollTop
    })
    expect(scrollTop).toBe(850)
    const base = (await (await page.$('iframe[data-doop-proto-frame="long"]'))!.boundingBox())!
    const scale = base.width / 1250
    expect(scale).toBeLessThan(1)
    await clickUntil(long, '#trigger', async () => !!(await page.$('[data-proto-overlay="menu"]')))
    await screen('menu')
    const menu = (await (await page.$('[data-proto-overlay="menu"]'))!.boundingBox())!
    expect(menu.y).toBeCloseTo(base.y + 1260 * scale, 0)
    expect(menu.width).toBeCloseTo(400 * scale, 0)
  })

  it('closes on Escape when presenting over the editor', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    await screen('home')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.playerClosed)
  })

  it('goes full screen from its button and F, leaving it on Esc before the player', async () => {
    await page.evaluate(() => document.documentElement.style.setProperty('--app-inset', '40px'))
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    await screen('home')
    const fullScreen = () => page.evaluate(() => document.fullscreenElement === document.documentElement)
    const label = () => page.$eval('[data-proto-full-screen]', (el) => el.getAttribute('aria-label'))
    const top = () => page.$eval('[data-prototype-player]', (el) => el.getBoundingClientRect().top)
    expect(await label()).toBe('Full screen')

    await page.click('[data-proto-full-screen]')
    await page.waitForFunction(() => document.fullscreenElement === document.documentElement)
    await page.waitForFunction(
      () => document.querySelector('[data-proto-full-screen]')?.getAttribute('aria-label') === 'Exit full screen',
    )
    /* over the shell's tab strip: the app inset no longer applies */
    expect(await top()).toBe(0)

    /* the first Esc leaves full screen, and only that */
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.fullscreenElement)
    await page.waitForFunction(
      () => document.querySelector('[data-proto-full-screen]')?.getAttribute('aria-label') === 'Full screen',
    )
    expect(await page.evaluate(() => window.playerClosed)).toBe(false)
    expect(await top()).toBe(40)

    /* F goes full screen once the screen has no key:f of its own; Esc twice
       leaves full screen, then the player */
    await (await screen('home')).click('#blank')
    await page.keyboard.press('f')
    await page.waitForFunction(() => document.fullscreenElement === document.documentElement)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.fullscreenElement)
    expect(await page.evaluate(() => window.playerClosed)).toBe(false)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.playerClosed)
    expect(await fullScreen()).toBe(false)
  })

  it('leaves full screen when the player closes', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))
    await screen('home')
    await page.click('[data-proto-full-screen]')
    await page.waitForFunction(() => document.fullscreenElement === document.documentElement)
    await page.click('[aria-label="Exit prototype"]')
    await page.waitForFunction(() => window.playerClosed)
    await page.waitForFunction(() => !document.fullscreenElement)
  })

  it('leaves F to a screen with a key:f interaction of its own', async () => {
    await page.evaluate((canvas) => window.seed(canvas), {
      ...CANVAS,
      frames: CANVAS.frames.map((f) =>
        f.id === 'home'
          ? {
              ...f,
              html: doc(
                `<button id="go">Open</button><div data-doop-on="key:f" data-doop-action="navigate:detail"></div>`,
              ),
            }
          : f,
      ),
    })
    await page.evaluate(() => window.play('home'))
    await screen('home')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    /* the runtime switches its triggers on a moment after the HTML lands */
    await page.waitForFunction(() => window.messages.some((m) => m?.type === 'doop:proto-result' && m.on))
    await page.keyboard.press('f')
    await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'DETAIL')
    await sleep(500)
    expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  })

  it('wires a navigation dropped on the bare area of a nested section to that section', async () => {
    const parent = { id: 'parent', name: 'Flow', x: 430, y: -60, width: 550, height: 460 }
    const child = { id: 'child', name: 'Checkout', x: 480, y: -20, width: 450, height: 380 }
    const canvas = {
      ...CANVAS,
      pages: [{ id: 'p', name: 'Shop', sections: [parent, child] }],
      frames: [frame('home', '<button id="link">Continue</button>'), frame('next', '<button>Pay</button>', 500)],
    }
    await page.setRequestInterception(true)
    let saved = ''
    page.on('request', async (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/frames/home') {
        saved = JSON.parse(request.postData()!).html
        await request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...canvas.frames[0], html: saved }),
        })
      } else await request.continue()
    })
    await page.evaluate((canvas) => {
      window.seed(canvas)
      window.mountStage(true)
    }, canvas)
    await pageOpened(page)
    await page.evaluate(() => window.setViewport({ x: 20, y: 120, zoom: 0.7 }))
    await nextFrames(page)
    await page.waitForSelector('iframe[data-doop-frame]')
    await page.evaluate(() => window.pickElement({ frameId: 'home', selector: '#link' }))
    await page.waitForSelector('[data-proto-handle]')
    const box = (selector: string) => page.$eval(selector, (e) => e.getBoundingClientRect().toJSON() as DOMRect)
    const handle = await box('[data-proto-handle]')
    const target = await box('[data-section="child"]')
    await page.mouse.move(handle.left + handle.width / 2, handle.top + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.left + target.width / 2, target.bottom - 12, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => saved).toContain('data-doop-action="section:p/child"')
    await page.waitForSelector('[data-proto-connector]')
  })

  it('draws connectors and the flow start in Prototype mode only', async () => {
    const pages = [{ id: 'p', name: 'Flow', startFrameId: 'home' }]
    await page.evaluate((canvas) => window.seed(canvas), { ...CANVAS, pages })
    await page.evaluate(() => window.mountStage(false))
    await page.waitForSelector('iframe[data-doop-frame]')
    /* the overlay draws with the stage or not at all */
    await nextFrames(page)
    expect(await page.$('[data-prototype-overlay]')).toBeNull()

    await page.evaluate(() => window.mountStage(true))
    await pageOpened(page)
    /* home → detail and home → menu; detail's Back and menu's Close are badges */
    await page.waitForFunction(() => document.querySelectorAll('[data-proto-connector]').length === 2)
    expect(await page.$eval('[data-flow-start]', (el) => (el as HTMLElement).dataset.flowStart)).toBe('home')

    /* a selected frame shows only the links into and out of it: connectors
       and the label-only links (detail's Back, menu's Close) alike */
    const shown = (connectors: number, labels: number) =>
      page.waitForFunction(
        (connectors, labels) =>
          document.querySelectorAll('[data-proto-connector]').length === connectors &&
          document.querySelectorAll('[data-proto-badge]').length === labels,
        {},
        connectors,
        labels,
      )
    await shown(2, 2)
    await page.evaluate(() => window.selectFrame('detail'))
    await shown(1, 1)
    await page.evaluate(() => window.selectFrame('home'))
    await shown(2, 0)
    await page.evaluate(() => window.selectFrame('menu'))
    await shown(1, 1)
    await page.evaluate(() => window.selectFrame(null))
    await shown(2, 2)
    /* a picked element counts as its frame being selected */
    await page.evaluate(() => window.pickElement({ frameId: 'detail', selector: 'body > button' }))
    await shown(1, 1)
    await page.evaluate(() => window.pickElement(null))
    await shown(2, 2)
  })

  it('lets a click on a badge reach the design beneath it', async () => {
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.mountStage(true))
    await pageOpened(page)
    const shown = (connectors: number, badges: number) =>
      page.waitForFunction(
        (connectors, badges) =>
          document.querySelectorAll('[data-proto-connector]').length === connectors &&
          document.querySelectorAll('[data-proto-badge]').length === badges,
        {},
        connectors,
        badges,
      )
    await shown(2, 2)
    /* detail's Back badge sits over detail's own frame */
    const at = await page.$eval('[data-proto-label="Back"] [data-proto-badge] rect', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    expect(
      await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[data-prototype-overlay]'), at),
    ).toBe(false)
    /* the click lands on the frame: detail comes into focus, so only its
       incoming connector and its own badge stay */
    await page.mouse.click(at.x, at.y)
    await shown(1, 1)
  })

  it('gives side-by-side close buttons one badge, clear of the other badges', async () => {
    /* a modal footer: Cancel and the primary button, both close-overlay,
       with a Back button right beside them */
    const modal = frame(
      'modal',
      `<div style="display:flex;gap:8px;padding-top:200px">
         <button id="cancel" style="width:100px;height:32px" data-doop-on="click" data-doop-action="close-overlay">Cancel</button>
         <button id="primary" style="width:140px;height:32px" data-doop-on="click" data-doop-action="close-overlay">Back up 3 files</button>
         <button id="prev" style="width:80px;height:32px" data-doop-on="click" data-doop-action="back">Back</button>
       </div>`,
    )
    await page.evaluate((canvas) => window.seed(canvas), { ...CANVAS, frames: [modal] })
    await page.evaluate(() => window.mountStage(true))
    await pageOpened(page)
    await page.waitForFunction(() => document.querySelectorAll('[data-proto-badge]').length === 2)
    const badges = await page.$$eval('[data-proto-badge]', (els) =>
      els.map((el) => {
        const r = el.querySelector('rect')!.getBoundingClientRect()
        return {
          label: el.getAttribute('aria-label'),
          title: el.querySelector('title')?.textContent,
          text: el.querySelectorAll('text').length,
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        }
      }),
    )
    /* an icon each, no text on the canvas; what it does is its tooltip */
    expect(badges.map((b) => b.label).sort((x, y) => x!.localeCompare(y!))).toEqual(['Back', 'Close overlay'])
    for (const badge of badges) {
      expect(badge.title).toBe(badge.label)
      expect(badge.text).toBe(0)
    }
    const [a, b] = badges
    const apart = a!.right <= b!.left || b!.right <= a!.left || a!.bottom <= b!.top || b!.bottom <= a!.top
    expect(apart).toBe(true)
    /* each badge sits right of its hotspot, whose outline is dotted, not filled */
    const spots = await page.$$eval('[data-proto-hotspot]', (els) =>
      els.map((el) => ({
        right: el.getBoundingClientRect().right,
        dash: el.getAttribute('stroke-dasharray'),
        fill: el.getAttribute('fill'),
      })),
    )
    expect(spots).toHaveLength(3)
    for (const spot of spots) {
      expect(spot.dash).toBeTruthy()
      expect(spot.fill).toBe('none')
    }
    const close = badges.find((badge) => badge.label === 'Close overlay')!
    const back = badges.find((badge) => badge.label === 'Back')!
    expect(close.left).toBeGreaterThan(spots[1]!.right)
    expect(back.left).toBeGreaterThan(spots[2]!.right)
    /* a hollow node on each hotspot, and a curve from each into its badge:
       Cancel and the primary button each draw their own to the one they share */
    expect(await page.$$eval('[data-proto-node]', (els) => els.length)).toBe(3)
    const ends = (label: string) =>
      page.$$eval(`[data-proto-label="${label}"]`, ([group]) => {
        const badge = group!.querySelector('[data-proto-badge] rect')!
        const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((a) => Number(badge.getAttribute(a)))
        return [...group!.querySelectorAll<SVGPathElement>('[data-proto-leader]')].map((path) => {
          const end = path.getPointAtLength(path.getTotalLength())
          const slack = 0.01
          return end.x >= x! - slack && end.x <= x! + w! + slack && end.y >= y! - slack && end.y <= y! + h! + slack
        })
      })
    expect(await ends('Close overlay')).toEqual([true, true])
    expect(await ends('Back')).toEqual([true])
    /* Cancel's node fits the gap before the primary button, clear of its outline */
    const gap = await page.$$eval('[data-proto-node]', (nodes) =>
      nodes.map((n) => {
        const r = n.getBoundingClientRect()
        return { left: r.left, right: r.right }
      }),
    )
    const [cancelSpot, primarySpot] = await page.$$eval('[data-proto-hotspot]', (els) =>
      els.slice(0, 2).map((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right }
      }),
    )
    const cancelNode = gap.find((n) => n.left < primarySpot!.left && n.right > cancelSpot!.right - 4)!
    expect(cancelNode.right).toBeLessThanOrEqual(primarySpot!.left + 1)
  })

  /* a screen taller than the player sits in the player's scroller, and a
     document a little longer than its frame scrolls first: a real gesture
     stays with that document once it starts there, so what it leaves over has
     to be handed on, or the screen stops a few px down */
  it('scrolls a tall screen on with the wheel its own document has no use for', async () => {
    /* 2140px of content in a 2000px frame; the list keeps its scroll to itself */
    const tall: Canvas = {
      ...CANVAS,
      frames: [
        {
          ...frame(
            'home',
            `<button>Top</button>
             <div id="list" style="height:200px;overflow-y:auto;overscroll-behavior:contain"><div style="height:260px"></div></div>
             <div style="height:1840px"></div>`,
          ),
          height: 2000,
        },
      ],
    }
    const scrolled = () => page.$eval('[data-proto-screen="home"]', (el) => el.scrollTop)
    const relayed = () => page.evaluate(() => window.messages.filter((m) => m.type === 'doop:proto-wheel').length)
    try {
      await page.evaluate(() => localStorage.setItem('doop:proto-scaling', 'actual'))
      await page.evaluate((canvas) => window.seed(canvas), tall)
      await page.evaluate(() => window.play('home'))
      const home = await screen('home')
      const overflow = await home.evaluate(() => document.documentElement.scrollHeight - innerHeight)
      expect(overflow).toBe(100)
      /* below the list, on the page itself */
      await page.mouse.move(500, BAR + 400)
      /* the relay is on a moment after the HTML lands; until then the browser
         chains the wheel itself. The document takes what it can first, and a
         relayed wheel then moves the screen by its own distance, once (not
         again by the browser's chaining) */
      for (let attempt = 0; ; attempt++) {
        if (attempt === 40) throw new Error('no wheel was handed to the player')
        const [before, count] = [await scrolled(), await relayed()]
        await page.mouse.wheel({ deltaY: 60 })
        await sleep(50)
        if ((await relayed()) === count) continue
        expect((await relayed()) - count).toBe(1)
        expect(await home.evaluate(() => scrollY)).toBe(overflow)
        expect((await scrolled()) - before).toBe(60)
        break
      }

      /* over the contained list, at its end and past it: nothing is handed on */
      await page.evaluate(() => document.querySelector('[data-proto-screen="home"]')!.scrollTo(0, 0))
      await page.mouse.move(500, BAR + 60 + 100 - overflow)
      const [before, count] = [await scrolled(), await relayed()]
      for (let turn = 0; turn < 4; turn++) {
        await page.mouse.wheel({ deltaY: 60 })
        await sleep(50)
      }
      expect(await home.$eval('#list', (el) => el.scrollTop)).toBe(60)
      expect(await relayed()).toBe(count)
      expect(await scrolled()).toBe(before)
    } finally {
      await page.evaluate(() => localStorage.removeItem('doop:proto-scaling'))
    }
  })

  it("steps the prototype with a mouse's Back button and leaves the browser's history alone", async () => {
    /* presenting over the editor: the history behind the player is the app's
       (in the desktop shell, the tab opened before), not the prototype's */
    await page.evaluate(() => {
      history.pushState({}, '', '#opened')
      history.pushState({}, '', '#later')
      history.back()
    })
    await page.waitForFunction(() => location.hash === '#opened')
    await page.evaluate((canvas) => window.seed(canvas), CANVAS)
    await page.evaluate(() => window.play('home'))

    /* over the screen, where its own document hears the button */
    await clickUntil(await screen('home'), '#go', async () => (await current()) === 'DETAIL')
    await screen('detail')
    await page.waitForFunction(() => !document.querySelector('iframe[data-doop-proto-frame="home"]'))
    for (let attempt = 0; (await current()) !== 'HOME'; attempt++) {
      if (attempt === 40) throw new Error('the Back button never stepped the prototype')
      await page.mouse.click(500, BAR + 300, { button: 'back' })
      await sleep(50)
    }
    expect(await page.evaluate(() => location.hash)).toBe('#opened')

    await clickUntil(await screen('home'), '#go', async () => (await current()) === 'DETAIL')
    await page.waitForFunction(() => !document.querySelector('iframe[data-doop-proto-frame="home"]'))
    /* the step travels on the runtime's private port: a design's own script
       cannot ask for one */
    await (
      await screen('detail')
    ).evaluate(() => parent.postMessage({ type: 'doop:proto-step', direction: 'back' }, '*'))
    await (await screen('detail')).evaluate(() => parent.postMessage({ event: 'side-button', direction: 'back' }, '*'))
    await sleep(150)
    expect(await current()).toBe('DETAIL')

    /* over the player's own bar */
    await page.mouse.click(500, BAR / 2, { button: 'back' })
    await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'HOME')

    /* on the first screen there is nowhere to go, and Forward has no step */
    await page.mouse.click(500, BAR / 2, { button: 'back' })
    await page.mouse.click(500, BAR / 2, { button: 'forward' })
    await sleep(100)
    expect(await current()).toBe('HOME')
    expect(await page.evaluate(() => location.hash)).toBe('#opened')
  })

  it('keeps interactions inert in a frame the editor drives', async () => {
    await page.evaluate(() => window.addRawFrame())
    const handle = await page.waitForSelector('iframe#raw')
    const raw = await handle!.contentFrame()
    await page.waitForFunction(() => window.messages.some((m) => m.type === 'doop:frame-ready'))
    const html = doc('<button id="go" data-doop-on="click" data-doop-action="navigate:detail">Go</button>')
    await page.evaluate((html) => {
      window.messages = []
      ;(document.querySelector('iframe#raw') as HTMLIFrameElement).contentWindow!.postMessage(
        { type: 'doop:html', html },
        '*',
      )
    }, html)
    await raw.waitForSelector('#go')
    const actions = () => page.evaluate(() => window.messages.filter((m) => m.type === 'doop:proto-action').length)

    /* canvas mode: the runtime never turned prototype mode on */
    await raw.click('#go')
    /* the click posts its action at once: it would be in before the answer */
    await frameBarrier(page, 'iframe#raw')
    expect(await actions()).toBe(0)

    /* text-edit mode wins over prototype mode */
    const post = (message: Record<string, unknown>) =>
      page.evaluate(
        (message) =>
          (document.querySelector('iframe#raw') as HTMLIFrameElement).contentWindow!.postMessage(message, '*'),
        message,
      )
    await post({ type: 'doop:proto', on: true })
    await post({ type: 'doop:edit', on: true })
    /* both switches are in before the click */
    await frameBarrier(page, 'iframe#raw')
    await raw.click('#go')
    await frameBarrier(page, 'iframe#raw')
    expect(await actions()).toBe(0)

    /* the player's mode: the same click navigates */
    await post({ type: 'doop:edit', on: false })
    await raw.click('#go')
    await page.waitForFunction(() => window.messages.some((m) => m.type === 'doop:proto-action'))
    expect(
      await page.evaluate(() => window.messages.find((m) => m.type === 'doop:proto-action')!.interaction),
    ).toMatchObject({ action: 'navigate', target: 'detail' })
  })

  it('fires no key or delay interaction on a hidden element and leaves it out of the scan', async () => {
    await page.evaluate(() => window.addRawFrame())
    const handle = await page.waitForSelector('iframe#raw')
    const raw = await handle!.contentFrame()
    await page.waitForFunction(() => window.messages.some((m) => m.type === 'doop:frame-ready'))
    /* a menu closed the way the real design closed it, wired items inside */
    const html = doc(
      `<button id="shown" data-doop-on="key:k" data-doop-action="navigate:detail">Shown</button>
       <div id="menu" style="opacity:0;pointer-events:none">
         <button id="pick" data-doop-on="key:j" data-doop-action="overlay:menu">Select file</button>
         <button id="later" data-doop-on="delay:150" data-doop-action="navigate:gone">Later</button>
       </div>
       <button id="gone" style="visibility:hidden" data-doop-on="key:g" data-doop-action="back">Gone</button>
       <button id="none" style="display:none" data-doop-on="key:n" data-doop-action="back">None</button>
       <div id="flat" style="height:0" data-doop-on="click" data-doop-action="back"></div>
       <div id="empty" data-doop-on="key:e" data-doop-action="navigate:home"></div>
       <button id="closing" data-doop-on="delay:300" data-doop-action="navigate:closed">Closing</button>`,
    )
    const post = (message: Record<string, unknown>) =>
      page.evaluate(
        (message) =>
          (document.querySelector('iframe#raw') as HTMLIFrameElement).contentWindow!.postMessage(message, '*'),
        message,
      )
    await post({ type: 'doop:html', html })
    await raw.waitForSelector('#closing')
    await page.evaluate(() => (window.messages = []))
    await post({ type: 'doop:proto', on: true })
    /* the scheduled delay's element hides before it comes due */
    await raw.$eval('#closing', (el) => ((el as HTMLElement).style.display = 'none'))

    type Reply = { type?: string; reqId?: string; handled?: boolean; items?: { selector: string }[] }
    const reply = async (message: Record<string, unknown>, type: string) => {
      await post(message)
      await page.waitForFunction(
        (type, reqId) => window.messages.some((m) => m.type === type && (m as Reply).reqId === reqId),
        {},
        type,
        message.reqId,
      )
      return page.evaluate(
        (type, reqId) => window.messages.find((m) => m.type === type && (m as Reply).reqId === reqId) as Reply,
        type,
        message.reqId,
      )
    }
    const key = async (k: string) =>
      (await reply({ type: 'doop:proto-key', reqId: `key-${k}`, key: k }, 'doop:proto-key-result')).handled
    expect(await key('j')).toBe(false)
    expect(await key('g')).toBe(false)
    expect(await key('n')).toBe(false)
    expect(await key('k')).toBe(true)
    /* an empty div still carries a key: it has no size, but nothing hides it */
    expect(await key('e')).toBe(true)

    const scan = await reply({ type: 'doop:proto-scan', reqId: 'scan' }, 'doop:proto-scan-result')
    /* only what can be seen is reported; the empty key carrier counts */
    expect(scan.items!.map((item) => item.selector).sort()).toEqual(['#empty', '#shown'])

    /* both delays come due and neither fires: only the keys' navigations went out */
    await sleep(500)
    const actions = await page.evaluate(() =>
      window.messages.filter((m) => m.type === 'doop:proto-action').map((m) => m.interaction!.target),
    )
    expect(actions).toEqual(['detail', 'home'])
  })

  it('draws nothing for a hidden hotspot, whatever is in focus', async () => {
    const hiddenHome = frame(
      'home',
      `<button id="go" data-doop-on="click" data-doop-action="navigate:detail">Open</button>
       <div style="opacity:0;pointer-events:none">
         <button id="pick" data-doop-on="click" data-doop-action="overlay:menu">Select file</button>
       </div>
       <button id="none" style="display:none" data-doop-on="click" data-doop-action="back">None</button>`,
    )
    await page.evaluate((canvas) => window.seed(canvas), {
      ...CANVAS,
      frames: [hiddenHome, ...CANVAS.frames.slice(1)],
    })
    await page.evaluate(() => window.mountStage(true))
    await pageOpened(page)
    /* count the hotspot boxes: wait for the count, then hold it a moment, so
       a late scan of the hidden ones would show */
    const counts = () =>
      page.evaluate(() => [
        document.querySelectorAll('[data-proto-hotspot]').length,
        document.querySelectorAll('[data-proto-connector]').length,
      ])
    const drawn = async (rects: number, connectors: number) => {
      await expect.poll(counts).toEqual([rects, connectors])
      await sleep(300)
      expect(await counts()).toEqual([rects, connectors])
    }
    /* nothing selected: Open → detail, detail's Back and menu's Close; no
       box or connector for the closed menu's item or the display:none one */
    await drawn(3, 1)
    /* its own frame selected: still only Open */
    await page.evaluate(() => window.selectFrame('home'))
    await drawn(1, 1)
    /* the frame it would open selected: only menu's Close */
    await page.evaluate(() => window.selectFrame('menu'))
    await drawn(1, 0)
    /* the hidden element picked: no hotspot of its own either */
    await page.evaluate(() => window.pickElement({ frameId: 'home', selector: '#pick' }))
    await drawn(1, 1)
  })

  describe('overlay settings', () => {
    const sized = (id: string, body: string, width: number, height: number, x: number): Frame => ({
      ...frame(id, body, x),
      width,
      height,
    })
    /* a dropdown under its button, one that stays open on an outside click,
       a centred modal with no settings, and a menu item that swaps */
    const DROPDOWN: Canvas = {
      ...CANVAS,
      frames: [
        frame(
          'home',
          `<button id="drop" data-doop-on="click" data-doop-action="overlay:dropmenu" data-doop-overlay-position="anchor" data-doop-overlay-offset="0,64">Menu</button>
           <button id="sticky" data-doop-on="click" data-doop-action="overlay:dropmenu" data-doop-overlay-position="anchor" data-doop-overlay-offset="170,0" data-doop-overlay-close-outside="false">Sticky</button>
           <button id="modal" data-doop-on="click" data-doop-action="overlay:dropmenu">Modal</button>`,
        ),
        sized(
          'dropmenu',
          `<button id="swap" data-doop-on="click" data-doop-action="swap-overlay:other" data-doop-overlay-position="top-right">Swap</button>
           <button id="close" data-doop-on="click" data-doop-action="close-overlay">Close</button>`,
          160,
          120,
          500,
        ),
        sized(
          'other',
          `<button id="done" data-doop-on="click" data-doop-action="close-overlay">Done</button>`,
          200,
          100,
          1000,
        ),
      ],
    }

    type Box = { left: number; top: number; width: number; height: number }
    const box = (selector: string) =>
      page.$eval(selector, (el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      }) as Promise<Box>
    const overlays = () =>
      page.$$eval('[data-proto-overlay]', (els) => els.map((el) => el.getAttribute('data-proto-overlay')))

    beforeEach(async () => {
      await page.evaluate((canvas) => window.seed(canvas), DROPDOWN)
      await page.evaluate(() => window.play('home'))
    })

    it('opens an anchored overlay at the trigger plus its offset, bare, and closes it on an outside click', async () => {
      const home = await screen('home')
      await clickUntil(home, '#drop', async () => !!(await page.$('[data-proto-overlay="dropmenu"]')))
      await screen('dropmenu')
      const base = await box('iframe[data-doop-proto-frame="home"]')
      const menu = await box('[data-proto-overlay="dropmenu"]')
      /* #drop is the screen's first element, at its top-left: the menu opens 64px below that */
      expect(menu.left).toBeCloseTo(base.left, 0)
      expect(menu.top).toBeCloseTo(base.top + 64, 0)
      expect(menu.width).toBeCloseTo(160, 0)
      expect(await page.$('[data-proto-backdrop]')).toBeNull()
      expect(await page.$eval('[data-proto-scrim]', (el) => getComputedStyle(el).backgroundColor)).toBe(
        'rgba(0, 0, 0, 0)',
      )

      /* outside the menu, on the covered screen: it closes and the screen's own Modal never opens */
      const modal = await home.$eval('#modal', (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      await page.mouse.click(base.left + modal.x, base.top + modal.y)
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      await sleep(300)
      expect(await overlays()).toEqual([])
    })

    it('keeps an overlay that does not close outside open on an outside click', async () => {
      const home = await screen('home')
      await clickUntil(home, '#sticky', async () => !!(await page.$('[data-proto-overlay="dropmenu"]')))
      await screen('dropmenu')
      const base = await box('iframe[data-doop-proto-frame="home"]')
      const menu = await box('[data-proto-overlay="dropmenu"]')
      /* #sticky is the second button: 60px down, and the offset runs it past the screen's right half */
      expect(menu.left).toBeCloseTo(base.left + 170, 0)
      expect(menu.top).toBeCloseTo(base.top + 60, 0)
      await page.mouse.click(20, BAR + 20)
      await sleep(400)
      expect(await overlays()).toEqual(['dropmenu'])
      /* Escape still closes it */
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
    })

    it('keeps an open dropdown aligned as its inner panel scrolls', async () => {
      await page.evaluate(
        (html) => window.editFrame('home', html),
        doc(`<div id="scroller" style="overflow:auto;height:250px">
          <div style="height:140px"></div>
          <button id="scroll-trigger" data-doop-on="click" data-doop-action="overlay:dropmenu"
            data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">Menu</button>
          <div style="height:500px"></div>
        </div>`),
      )
      const home = await screen('home')
      await home.waitForSelector('#scroll-trigger')
      const scrollTo = (top: number) =>
        home.$eval(
          '#scroller',
          (el, top) => {
            el.scrollTop = top
            return el.scrollTop
          },
          top,
        )
      await scrollTo(40)
      const menuSelector = '[data-proto-overlay="dropmenu"]'
      await clickUntil(home, '#scroll-trigger', async () => !!(await page.$(menuSelector)))
      await screen('dropmenu')
      const gap = async () => {
        const { top } = await box('iframe[data-doop-proto-frame="home"]')
        const bottom = await home.$eval('#scroll-trigger', (el) => el.getBoundingClientRect().bottom)
        return Math.round((await box(menuSelector)).top - top - bottom)
      }
      expect(await gap()).toBe(0)
      expect(await scrollTo(120)).toBe(120)
      await expect.poll(gap, { timeout: 3_000 }).toBe(0)
    })

    it('follows the same trigger after a live edit reorders the buttons', async () => {
      const button = (id: string, elementId: string) => `<button id="${id}" data-doop-id="${elementId}"
          data-doop-on="click" data-doop-action="overlay:dropmenu" data-doop-overlay-position="anchor"
          data-doop-overlay-offset="0,60">${id}</button>`
      const edit = (html: string) => page.evaluate((html) => window.editFrame('home', html), doc(html))
      await edit(button('first', 'first1') + button('second', 'second'))
      const home = await screen('home')
      await home.waitForSelector('#first')
      const menuSelector = '[data-proto-overlay="dropmenu"]'
      await clickUntil(home, '#first', async () => !!(await page.$(menuSelector)))
      await screen('dropmenu')
      const start = (await box(menuSelector)).top

      await edit(button('second', 'second') + button('renamed-first', 'first1'))
      await home.waitForSelector('#renamed-first')
      await expect.poll(async () => Math.round((await box(menuSelector)).top - start), { timeout: 3_000 }).toBe(60)

      await edit(button('second', 'second'))
      await home.waitForSelector('#renamed-first', { hidden: true })
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      await edit(button('first', 'first1') + button('second', 'second'))
      await home.waitForSelector('#first')
      await expect.poll(async () => Math.round((await box(menuSelector)).top - start), { timeout: 3_000 }).toBe(0)
    })

    it('keeps the last position when a live edit replaces an unkeyed trigger', async () => {
      const first = `<button class="first" data-doop-on="click" data-doop-action="overlay:dropmenu"
        data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">First</button>`
      const second = '<button class="second" style="margin-top:24px">Second</button>'
      const edit = (html: string) => page.evaluate((html) => window.editFrame('home', html), doc(html))
      await edit(first + second)
      const home = await screen('home')
      await home.waitForSelector('.first')
      const menuSelector = '[data-proto-overlay="dropmenu"]'
      await clickUntil(home, '.first', async () => !!(await page.$(menuSelector)))
      await screen('dropmenu')
      const start = (await box(menuSelector)).top

      await edit(second + first)
      await home.waitForSelector('body > :first-child.second')
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      expect((await box(menuSelector)).top).toBeCloseTo(start, 0)
    })

    it('keeps a submenu attached when its parent overlay and trigger move at half scale', async () => {
      await page.setViewport({ width: 200, height: 700 })
      await page.evaluate(
        (home, menu) => {
          window.editFrame('home', home)
          window.editFrame('dropmenu', menu)
        },
        doc(`<div style="height:100px"></div>
          <button id="parent-trigger" data-doop-on="click" data-doop-action="overlay:dropmenu"
            data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">Menu</button>
          <div style="height:500px"></div>`),
        doc(`<button id="submenu-trigger" data-doop-on="click" data-doop-action="overlay:other"
          data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">Submenu</button>`),
      )
      const home = await screen('home')
      await home.waitForSelector('#parent-trigger')
      await clickUntil(home, '#parent-trigger', async () => !!(await page.$('[data-proto-overlay="dropmenu"]')))
      const menuFrame = await screen('dropmenu')
      await clickUntil(menuFrame, '#submenu-trigger', async () => !!(await page.$('[data-proto-overlay="other"]')))
      await screen('other')
      const menu = () => box('[data-proto-overlay="dropmenu"]')
      const submenu = () => box('[data-proto-overlay="other"]')
      const start = (await menu()).top
      expect((await submenu()).top - start).toBeCloseTo(30, 0)

      await home.evaluate(() => window.scrollTo(0, 40))
      await expect.poll(async () => Math.round((await menu()).top - start), { timeout: 3_000 }).toBe(-20)
      expect((await submenu()).top - (await menu()).top).toBeCloseTo(30, 0)

      await menuFrame.$eval('#submenu-trigger', (el) => ((el as HTMLElement).style.marginTop = '24px'))
      await expect.poll(async () => Math.round((await submenu()).top - (await menu()).top)).toBe(42)
    })

    it('keeps the last position while the dropdown trigger is hidden', async () => {
      const home = await screen('home')
      const menuSelector = '[data-proto-overlay="dropmenu"]'
      await clickUntil(home, '#sticky', async () => !!(await page.$(menuSelector)))
      await screen('dropmenu')
      const start = (await box(menuSelector)).top
      const styleTrigger = (style: Partial<CSSStyleDeclaration>) =>
        home.$eval(
          '#sticky',
          (el, style) => {
            Object.assign((el as HTMLElement).style, style)
          },
          style,
        )
      await styleTrigger({ display: 'none' })
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      expect((await box(menuSelector)).top).toBeCloseTo(start, 0)

      await styleTrigger({ display: '', visibility: 'hidden', marginTop: '24px' })
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      expect((await box(menuSelector)).top).toBeCloseTo(start, 0)

      await styleTrigger({ visibility: '' })
      await expect.poll(async () => Math.round((await box(menuSelector)).top - start)).toBe(24)
    })

    it('keeps a submenu attached while the parent overlay slides into place', async () => {
      await page.evaluate(
        (home, menu) => {
          window.editFrame('home', home)
          window.editFrame('dropmenu', menu)
        },
        doc(`<button id="sliding-trigger" data-doop-on="click" data-doop-action="overlay:dropmenu"
          data-doop-transition="slide-left" data-doop-duration="3000">Menu</button>`),
        doc(`<button id="sliding-submenu" data-doop-on="click" data-doop-action="overlay:other"
          data-doop-overlay-position="anchor" data-doop-overlay-offset="0,60">Submenu</button>`),
      )
      const home = await screen('home')
      await home.waitForSelector('#sliding-trigger')
      const menuSelector = '[data-proto-overlay="dropmenu"]'
      const submenuSelector = '[data-proto-overlay="other"]'
      await clickUntil(home, '#sliding-trigger', async () => !!(await page.$(menuSelector)))
      const menu = await screen('dropmenu')
      await page.waitForFunction(
        (selector) => document.querySelector(selector)?.getAnimations().length,
        {},
        menuSelector,
      )
      await clickUntil(menu, '#sliding-submenu', async () => !!(await page.$(submenuSelector)))
      await screen('other')
      const animationWasRunning = await page.$eval(menuSelector, async (el) => {
        const animation = el.getAnimations()[0]
        const running = animation?.playState === 'running'
        animation?.finish()
        await new Promise((resolve) => requestAnimationFrame(resolve))
        return running
      })
      expect(animationWasRunning).toBe(true)
      await expect
        .poll(async () => Math.round((await box(submenuSelector)).left - (await box(menuSelector)).left), {
          timeout: 3_000,
        })
        .toBe(0)
    })

    it('swaps the top overlay instead of stacking another', async () => {
      const home = await screen('home')
      await clickUntil(home, '#drop', async () => !!(await page.$('[data-proto-overlay="dropmenu"]')))
      const menu = await screen('dropmenu')
      await clickUntil(menu, '#swap', async () => !!(await page.$('[data-proto-overlay="other"]')))
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay="dropmenu"]'))
      expect(await overlays()).toEqual(['other'])
      /* top-right: against the screen's top and right edges */
      const base = await box('iframe[data-doop-proto-frame="home"]')
      const other = await box('[data-proto-overlay="other"]')
      expect(other.left + other.width).toBeCloseTo(base.left + base.width, 0)
      expect(other.top).toBeCloseTo(base.top, 0)
      /* one close leaves the base screen: nothing was stacked under it */
      const swapped = await screen('other')
      await clickUntil(swapped, '#done', async () => !(await page.$('[data-proto-overlay]')))
    })

    it('previews where an anchored overlay opens on the canvas, and a drag moves it', async () => {
      await page.evaluate(() => window.mountStage(true))
      await pageOpened(page)
      await page.waitForSelector('iframe[data-doop-frame]')
      await page.evaluate(() => window.pickElement({ frameId: 'home', selector: '#drop' }))
      const preview = await page.waitForSelector('[data-proto-anchor-preview="dropmenu"]')
      /* world px: home sits at 0,0 and #drop at its top-left, so the box is at the offset */
      const style = () =>
        preview!.evaluate((el) => {
          const s = (el as HTMLElement).style
          return [s.left, s.top, s.width, s.height]
        })
      expect(await style()).toEqual(['0px', '64px', '160px', '120px'])
      expect(await preview!.evaluate((el) => el.textContent)).toContain('0, 64')

      const at = await box('[data-proto-anchor-preview="dropmenu"]')
      const zoom = at.width / 160
      await page.mouse.move(at.left + 20, at.top + 20)
      await page.mouse.down()
      await page.mouse.move(at.left + 20 + 30 * zoom, at.top + 20 + 10 * zoom, { steps: 4 })
      await page.mouse.up()
      await page.waitForFunction(() =>
        (document.querySelector('[data-proto-anchor-preview="dropmenu"]')?.textContent ?? '').includes('30, 74'),
      )
      /* the anchored overlay of another button shows nothing for this one */
      expect(await page.$$('[data-proto-anchor-preview]')).toHaveLength(1)
    })

    /* the preview's label and the connect handle are sized in screen px
       through --zoom, so they keep their size at any zoom without a render */
    it('keeps the anchor preview label and the connect handle at their screen size at 25%, 100% and 400%', async () => {
      await page.evaluate(() => window.mountStage(true))
      await pageOpened(page)
      await page.waitForSelector('iframe[data-doop-frame]')
      await page.evaluate(() => window.pickElement({ frameId: 'home', selector: '#drop' }))
      await page.waitForSelector('[data-proto-handle]')
      const labels: number[] = []
      for (const zoom of [0.25, 1, 4]) {
        await page.evaluate((zoom) => window.setViewport({ x: 40, y: 40, zoom }), zoom)
        await nextFrames(page)
        const preview = await box('[data-proto-anchor-preview="dropmenu"]')
        const handle = await box('[data-proto-handle]')
        labels.push((await box('[data-proto-anchor-preview="dropmenu"] > span')).height)
        expect(preview.width).toBeCloseTo(160 * zoom, 0)
        expect(handle.width).toBeCloseTo(14, 0)
        expect(handle.height).toBeCloseTo(14, 0)
        /* centred on #drop's right edge, half way down it (160 and 30 world px
           from the frame's corner); the preview's box starts 64 below that corner */
        expect(Math.abs(handle.left + 7 - preview.left - 160 * zoom)).toBeLessThan(1 + zoom)
        expect(Math.abs(handle.top + 7 - preview.top - (30 - 64) * zoom)).toBeLessThan(1 + zoom)
      }
      expect(Math.max(...labels) - Math.min(...labels)).toBeLessThan(0.5)
    })

    it('opens an overlay with no settings centred over a scrim that closes it, as before', async () => {
      const home = await screen('home')
      await clickUntil(home, '#modal', async () => !!(await page.$('[data-proto-overlay="dropmenu"]')))
      await screen('dropmenu')
      expect(await page.$('[data-proto-backdrop]')).not.toBeNull()
      const stage = await box('[data-proto-stage]')
      const menu = await box('[data-proto-overlay="dropmenu"]')
      expect(menu.left + menu.width / 2).toBeCloseTo(stage.left + stage.width / 2, 0)
      expect(menu.top + menu.height / 2).toBeCloseTo(stage.top + stage.height / 2, 0)
      await page.mouse.click(20, BAR + 20)
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
    })
  })

  describe('review fixes', () => {
    async function start(synced = false) {
      await page.evaluate((canvas) => window.seed(canvas), FLOW)
      await page.evaluate((synced) => (synced ? window.playSynced('home') : window.play('home')), synced)
      return screen('home')
    }

    /* a press fires on pointerdown, so retry it until the screen's runtime is on */
    async function pressUntil(frame: PuppeteerFrame, selector: string, done: () => Promise<boolean>) {
      for (let attempt = 0; attempt < 20; attempt++) {
        await frame.$eval(selector, (el) =>
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })),
        )
        for (let wait = 0; wait < 5; wait++) {
          if (await done()) return
          await sleep(50)
        }
      }
      throw new Error(`pressing ${selector} never took effect`)
    }

    it('walks repeated screens back to the start and forward again with the browser history', async () => {
      const home = await start(true)
      expect(await page.$eval('[aria-label="Back"]', (el) => (el as HTMLButtonElement).disabled)).toBe(true)
      await clickUntil(home, '#go', async () => (await current()) === 'DETAIL')
      const detail = await screen('detail')
      await clickUntil(detail, '#again', async () => (await current()) === 'HOME')

      const walk = async (step: 'back' | 'forward', expected: string) => {
        await page.evaluate((step) => (step === 'back' ? history.back() : history.forward()), step)
        await page.waitForFunction(
          (expected) => document.querySelector('[data-proto-current]')?.textContent === expected,
          {},
          expected,
        )
      }
      await walk('back', 'DETAIL')
      await walk('back', 'HOME')
      expect(await page.$eval('[aria-label="Back"]', (el) => (el as HTMLButtonElement).disabled)).toBe(true)
      await walk('forward', 'DETAIL')
      await walk('forward', 'HOME')
      expect(await page.$eval('[aria-label="Back"]', (el) => (el as HTMLButtonElement).disabled)).toBe(false)
    })

    it("goes back with a mouse's Back button after Restart in the desktop app, where the screens are still behind", async () => {
      await page.evaluate(() => {
        ;(window as typeof window & { __DOOP_DESKTOP__: string }).__DOOP_DESKTOP__ = '1.0.0'
      })
      const home = await start(true)
      await clickUntil(home, '#go', async () => (await current()) === 'DETAIL')
      await clickUntil(await screen('detail'), '#again', async () => (await current()) === 'HOME')
      await page.click('[aria-label="Restart prototype"]')
      await page.waitForSelector('[aria-label="Back"]:disabled')
      await page.mouse.click(500, BAR / 2, { button: 'back' })
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'DETAIL')
      /* and on the first screen it stays: Back there would switch tabs */
      await page.mouse.click(500, BAR / 2, { button: 'back' })
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'HOME')
      const path = await page.evaluate(() => location.href)
      await page.mouse.click(500, BAR / 2, { button: 'back' })
      await sleep(150)
      expect(await page.evaluate(() => location.href)).toBe(path)
      expect(await current()).toBe('HOME')
    })

    it('keeps overlays and press previews out of a section’s last visited screen', async () => {
      const flow = { id: 'flow', name: 'Browse', x: 450, y: -100, width: 1050, height: 500 }
      const peek = { id: 'peek', name: 'Preview', x: 970, y: -50, width: 480, height: 400 }
      const canvas = {
        ...CANVAS,
        pages: [{ id: 'p', name: 'Shop', sections: [flow, peek] }],
        frames: [
          frame(
            'home',
            '<button id="hold" data-doop-on="press" data-doop-action="section:p/peek" data-doop-transition="dissolve" data-doop-duration="4000">Hold</button><button id="modal" data-doop-on="click" data-doop-action="overlay:preview">Show</button><button id="go" data-doop-on="click" data-doop-action="section:p/flow">Go</button>',
          ),
          frame('first', '<button>First</button>', 500),
          frame(
            'preview',
            '<button id="close" data-doop-on="click" data-doop-action="close-overlay">Close</button>',
            1000,
          ),
        ],
      }
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, canvas)
      const home = await screen('home')
      await pressUntil(home, '#hold', async () => (await current()) === 'PREVIEW')
      await screen('preview')
      await home.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })))
      await expect.poll(current).toBe('HOME')
      await page.waitForSelector('[data-proto-role="still"]')
      const returned = await screen('home')
      await clickUntil(returned, '#modal', async () => !!(await page.$('[data-proto-overlay="preview"]')))
      await clickUntil(await screen('preview'), '#close', async () => !(await page.$('[data-proto-overlay]')))
      await clickUntil(returned, '#go', async () => (await current()) === 'FIRST')
    })

    it('reverts a press navigation released on the outgoing screen', async () => {
      const home = await start()
      await pressUntil(home, '#hold', async () => (await current()) === 'DETAIL')
      /* the dissolve keeps home mounted, switched off, while the pointer comes up there */
      await home.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })))
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'HOME')
    })

    it('keeps a held press pending through another interaction', async () => {
      const home = await start()
      await pressUntil(home, '#peek', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      await screen('menu')
      /* the overlay's key:Enter runs (its target is gone, so only a notice shows) */
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.body.textContent?.includes('no longer on the canvas'))
      await home.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })))
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
    })

    it('scrolls on a press scroll-to', async () => {
      const home = await start()
      await pressUntil(home, '#jump', () => home.evaluate(() => window.scrollY > 0))
      expect(await current()).toBe('HOME')
    })

    it('closes an overlay on Escape before the overlay screen runs its own key:Escape', async () => {
      const home = await start()
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      const menu = await screen('menu')
      await menu.$eval('#close', (el) => (el as HTMLElement).focus())
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      /* a key offered to the screen left uncovered would have been answered by now */
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      expect(await current()).toBe('HOME')
    })

    /* a design whose own script listens for Escape, as an in-frame dropdown
       does: registered after the runtime's listeners, on document or window */
    const withEscapeScript = (script: string): Canvas => ({
      ...FLOW,
      frames: FLOW.frames.map((f) =>
        f.id === 'menu' ? { ...f, html: f.html.replace('</body>', `<script>${script}</script></body>`) } : f,
      ),
    })
    const escSeen = (menu: PuppeteerFrame) =>
      menu.evaluate(() => (window as typeof window & { escSeen?: number }).escSeen)
    const openMenu = async (canvas: Canvas) => {
      await page.evaluate((canvas) => window.seed(canvas), canvas)
      await page.evaluate(() => window.play('home'))
      const home = await screen('home')
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      const menu = await screen('menu')
      expect(await escSeen(menu)).toBe(0)
      await menu.$eval('#close', (el) => (el as HTMLElement).focus())
      return menu
    }

    for (const target of ['document', 'window'])
      it(`leaves Escape to a screen whose script prevents it on ${target}`, async () => {
        const menu = await openMenu(
          withEscapeScript(
            `window.escSeen = 0; ${target}.addEventListener('keydown', (e) => { if (e.key === 'Escape') { window.escSeen++; e.preventDefault() } })`,
          ),
        )
        await page.keyboard.press('Escape')
        await menu.waitForFunction(() => (window as typeof window & { escSeen?: number }).escSeen === 1)
        await sleep(300)
        /* the overlay stays open, its key:Escape does not run, the player stays */
        expect(await page.$('[data-proto-overlay="menu"]')).not.toBeNull()
        expect(await current()).toBe('HOME')
        expect(await page.evaluate(() => window.playerClosed)).toBe(false)
      })

    it('still closes the overlay when a screen script sees Escape but leaves it', async () => {
      await openMenu(
        withEscapeScript(
          `window.escSeen = 0; document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.escSeen++ })`,
        ),
      )
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      await sleep(300)
      expect(await current()).toBe('HOME')
    })

    /* only the top screen takes input: the screen an overlay covers stays put */
    /* Only the delay test needs automatic navigation. In the focus test an
       800ms timer can detach the home iframe before the first interaction. */
    function coveredCanvas(withDelay: boolean): Canvas {
      return {
        ...CANVAS,
        frames: [
          frame(
            'home',
            `<button id="help" data-doop-on="click" data-doop-action="overlay:menu">Help</button>
           ${withDelay ? '<div data-doop-on="delay:800" data-doop-action="navigate:detail"></div>' : ''}
           <div data-doop-on="key:k" data-doop-action="navigate:detail"></div>`,
          ),
          frame('detail', `<button id="back" data-doop-on="click" data-doop-action="back">Back</button>`, 500),
          frame(
            'menu',
            `<button id="close" data-doop-on="click" data-doop-action="close-overlay">Close</button>
           <button id="more" data-doop-on="click" data-doop-action="overlay:sheet">More</button>
           <div data-doop-on="key:k" data-doop-action="close-overlay"></div>`,
            1000,
          ),
          frame(
            'sheet',
            `<button id="done" data-doop-on="click" data-doop-action="close-overlay">Done</button>
           <div data-doop-on="key:k" data-doop-action="close-overlay"></div>`,
            1500,
          ),
        ],
      }
    }
    const focusedScreen = () =>
      page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.doopProtoFrame)
    /* a wait that, when it never comes true, says where the focus and the overlays are */
    async function waitFor(label: string, check: () => boolean) {
      try {
        await page.waitForFunction(check)
      } catch (error) {
        const state = await page
          .evaluate(() => ({
            active: (document.activeElement as HTMLElement | null)?.outerHTML.slice(0, 120),
            overlays: [...document.querySelectorAll('[data-proto-overlay]')].map((el) =>
              el.getAttribute('data-proto-overlay'),
            ),
            current: document.querySelector('[data-proto-current]')?.textContent,
            messages: window.messages.map((m) => m.type).slice(-40),
          }))
          .catch(() => 'unavailable')
        throw new Error(`${label}: ${String(error)}\n${JSON.stringify(state)}`, { cause: error })
      }
    }

    it('runs only the top screen’s delays and keys while an overlay is open', async () => {
      await page.evaluate((canvas) => window.seed(canvas), coveredCanvas(true))
      await page.evaluate(() => window.play('home'))
      const home = await screen('home')
      /* a real click focuses the screen that opens the overlay */
      await home.$eval('#help', (el) => (el as HTMLElement).focus())
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      await screen('menu')
      /* home's delay comes due under the overlay and does nothing */
      await sleep(1000)
      expect(await current()).toBe('HOME')
      expect(await page.$('[data-proto-overlay="menu"]')).not.toBeNull()

      /* the key goes to the menu on top, not to home, which held the focus */
      await page.keyboard.press('k')
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      /* had home taken the key too, its navigation would have reached the page by now */
      await frameBarrier(page, 'iframe[data-doop-proto-frame="home"]')
      expect(await current()).toBe('HOME')
    })

    it('hands the focus back to the uncovered screen as nested overlays close', async () => {
      await page.evaluate((canvas) => window.seed(canvas), coveredCanvas(false))
      await page.evaluate(() => window.play('home'))
      const home = await screen('home')
      await home.$eval('#help', (el) => (el as HTMLElement).focus())
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      const menu = await screen('menu')
      await waitFor(
        'menu focused',
        () => (document.activeElement as HTMLElement | null)?.dataset.doopProtoFrame === 'menu',
      )
      await clickUntil(menu, '#more', async () => !!(await page.$('[data-proto-overlay="sheet"]')))
      await screen('sheet')
      await waitFor(
        'sheet focused',
        () => (document.activeElement as HTMLElement | null)?.dataset.doopProtoFrame === 'sheet',
      )
      await page.keyboard.press('k')
      await waitFor('sheet closed', () => !document.querySelector('[data-proto-overlay="sheet"]'))
      await expect.poll(focusedScreen).toBe('menu')
      await page.keyboard.press('k')
      await waitFor('menu closed', () => !document.querySelector('[data-proto-overlay]'))
      await expect.poll(focusedScreen).toBe('home')
      expect(await current()).toBe('HOME')
    })

    it('starts the delays of a live edit', async () => {
      const home = await start()
      /* the runtime is on once a click takes: an overlay opens */
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      await page.$eval('[data-proto-scrim]', (el) => (el as HTMLElement).click())
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      await page.evaluate(() =>
        window.editFrame(
          'home',
          '<!doctype html><html><head></head><body><button id="wait" data-doop-on="delay:100" data-doop-action="navigate:detail">Wait</button></body></html>',
        ),
      )
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'DETAIL')
    })
  })

  describe('frame menu and comments', () => {
    const current = () => page.$eval('[data-proto-current]', (el) => el.textContent)

    it('jumps to any frame from the menu, and Back returns', async () => {
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, CANVAS)
      await screen('home')
      await page.click('[data-proto-frame-menu]')
      await page.waitForSelector('[data-proto-jump="detail"]')
      const listed = await page.$$eval('[data-proto-jump]', (items) => items.map((i) => i.textContent))
      expect(listed).toEqual(['HOME', 'DETAIL', 'MENU'])
      await page.click('[data-proto-jump="detail"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'DETAIL')
      await screen('detail')
      await page.click('[aria-label="Back"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'HOME')
      expect(await current()).toBe('HOME')
    })

    it('steps through the page with the pager, and a click around the screen hides the UI', async () => {
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, CANVAS)
      await screen('home')
      const count = () => page.$eval('[data-proto-count]', (el) => el.textContent)
      expect(await count()).toBe('1 / 3')
      expect(await page.$eval('[aria-label="Previous frame"]', (el) => (el as HTMLButtonElement).disabled)).toBe(true)
      await page.click('[aria-label="Next frame"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-count]')?.textContent === '2 / 3')
      expect(await current()).toBe('DETAIL')
      await page.click('[aria-label="Next frame"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-count]')?.textContent === '3 / 3')
      expect(await page.$eval('[aria-label="Next frame"]', (el) => (el as HTMLButtonElement).disabled)).toBe(true)
      await page.click('[aria-label="Previous frame"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-count]')?.textContent === '2 / 3')
      /* the screen stepped to takes the keys, not the pager's button */
      await page.waitForFunction(() => document.activeElement?.matches('iframe[data-doop-proto-frame="detail"]'))

      /* the letterbox around the 400x300 screen, then back */
      const stage = await page.$eval('[data-proto-stage]', (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.left + 5, y: r.top + r.height / 2 }
      })
      const screenBox = () =>
        page.$eval('[data-proto-screen="detail"] > div', (el) => JSON.stringify(el.getBoundingClientRect()))
      const before = await screenBox()
      const shown = () =>
        page.$$eval('[data-proto-bar], [data-proto-pager]', (els) =>
          els.map((el) => getComputedStyle(el).visibility === 'visible'),
        )
      await page.mouse.click(stage.x, stage.y)
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-proto-bar], [data-proto-pager]')].every(
          (el) => getComputedStyle(el).visibility === 'hidden',
        ),
      )
      /* the UI keeps its room: the screen neither moves nor rescales */
      expect(await screenBox()).toBe(before)
      /* where the bar was brings it back, for a screen with no space around it */
      await page.mouse.click(500, BAR / 2)
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-proto-bar], [data-proto-pager]')].every(
          (el) => getComputedStyle(el).visibility === 'visible',
        ),
      )
      expect(await shown()).toEqual([true, true])
    })

    it('hands the keys to the screen stepped to when the step is pressed as the last screen appears', async () => {
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, CANVAS)
      await screen('home')
      await page.click('[aria-label="Next frame"]')
      await page.waitForFunction(() => document.activeElement?.matches('iframe[data-doop-proto-frame="detail"]'))
      /* Previous is pressed in the turn MENU is put on screen, which is before
         the player has switched MENU on: a mutation observer answers the render
         that shows it, ahead of that render's effects. MENU's switch then ran
         as the screen being left and took the step's hand-off with it, so no
         screen took the keys. */
      await page.evaluate(() => {
        const stage = document.querySelector('[data-proto-stage]')!
        const shown = new MutationObserver(() => {
          if (document.querySelector('[data-proto-screen="menu"]')?.getAttribute('data-proto-role') !== 'still') return
          shown.disconnect()
          document.querySelector<HTMLElement>('[aria-label="Previous frame"]')!.click()
          document.body.setAttribute('data-stepped-back', '')
        })
        shown.observe(stage, { subtree: true, attributes: true, attributeFilter: ['data-proto-role'] })
      })
      await page.click('[aria-label="Next frame"]')
      await page.waitForSelector('body[data-stepped-back]')
      await page.waitForFunction(() => document.querySelector('[data-proto-count]')?.textContent === '2 / 3')
      await page.waitForFunction(() => document.activeElement?.matches('iframe[data-doop-proto-frame="detail"]'))
    })

    it('pins a comment to the element clicked in comment mode, without playing it', async () => {
      await page.evaluate((canvas) => {
        window.posted = []
        const real = window.fetch.bind(window)
        window.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : input.toString()
          if (url.includes('/comments') && init?.method === 'POST') {
            if (typeof init.body !== 'string') throw new Error('Expected a JSON comment body')
            window.posted.push({ url, body: JSON.parse(init.body) as Record<string, unknown> })
            return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
          }
          return real(input, init)
        }
        window.seed(canvas)
        window.play('home')
      }, CANVAS)
      const home = await screen('home')
      await page.click('[data-proto-comments]')
      await page.waitForSelector('[data-proto-comment-surface]')
      const box = (await (await page.$('iframe[data-doop-proto-frame="home"]'))!.boundingBox())!
      const help = await home.$eval('#help', (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      /* the screen is drawn scaled: design px to the page's */
      const scale = box.width / 400
      await page.mouse.click(box.x + help.x * scale, box.y + help.y * scale)
      await page.waitForSelector('[data-proto-composer] textarea')
      /* "c" types into the comment; it does not leave comment mode */
      await page.type('[data-proto-composer] textarea', 'Nice copy')
      await page.keyboard.down('Control')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Control')
      await page.waitForFunction(() => window.posted.length === 1)
      const [posted] = await page.evaluate(() => window.posted)
      expect(posted!.url).toContain('/api/frames/home/comments')
      expect(posted!.body.text).toBe('Nice copy')
      expect(String(posted!.body.snippet)).toContain('Help')
      expect(await page.$('[data-proto-composer]')).toBeNull()
      /* the click commented: the Help overlay never opened */
      expect(await page.$('[data-proto-overlay]')).toBeNull()
      expect(await page.$('[data-proto-comment-surface]')).not.toBeNull()
      /* Esc leaves comment mode before it closes the player */
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-proto-comment-surface]'))
      expect(await page.evaluate(() => window.playerClosed)).toBe(false)
    })

    it("leaves C to a screen's own key:c interaction, and switches comment mode otherwise", async () => {
      const keyed: Canvas = {
        ...CANVAS,
        frames: [
          frame(
            'home',
            `<button id="go">Go</button><div data-doop-on="key:c" data-doop-action="navigate:detail"></div>`,
          ),
          ...CANVAS.frames.slice(1),
        ],
      }
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, keyed)
      await screen('home')
      await page.keyboard.press('c')
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'DETAIL')
      expect(await page.$('[data-proto-comment-surface]')).toBeNull()
      /* DETAIL has no key:c: C is comment mode */
      await screen('detail')
      await page.keyboard.press('c')
      await page.waitForSelector('[data-proto-comment-surface]')
    })

    it('scrolls a long screen under the comment cover', async () => {
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, FLOW)
      const home = await screen('home')
      await page.click('[data-proto-comments]')
      const surface = (await (await page.waitForSelector('[data-proto-comment-surface]'))!.boundingBox())!
      await page.mouse.move(surface.x + 50, surface.y + 50)
      await page.mouse.wheel({ deltaY: 400 })
      await home.waitForFunction(() => window.scrollY > 0)
    })

    it('picking the screen under an open overlay closes the overlay', async () => {
      await page.evaluate((canvas) => {
        window.seed(canvas)
        window.play('home')
      }, CANVAS)
      const home = await screen('home')
      await clickUntil(home, '#help', async () => !!(await page.$('[data-proto-overlay]')))
      await page.click('[data-proto-frame-menu]')
      await page.waitForSelector('[data-proto-jump="home"]')
      await page.click('[data-proto-jump="home"]')
      await page.waitForFunction(() => !document.querySelector('[data-proto-overlay]'))
      /* nothing was pushed: Back has nowhere to go */
      expect(await page.$eval('[aria-label="Back"]', (b) => (b as HTMLButtonElement).disabled)).toBe(true)
    })

    it("shows the screen's comment pins and dismisses an open thread outside it", async () => {
      const comment: ElementComment = {
        id: 'k1',
        canvasId: 'c',
        frameId: 'home',
        snippet: '',
        x: 200,
        y: 150,
        from: 'Ana',
        text: 'Too tight',
        at: 1,
      }
      await page.evaluate(
        (canvas, c) => {
          window.seed(canvas)
          window.seedComments([c])
          window.play('home')
        },
        CANVAS,
        comment,
      )
      await screen('home')
      const pin = '[aria-label="Ana: Too tight"]'
      const popover = '[data-comment-popover]'
      expect(await page.$(pin)).toBeNull()
      await page.click('[data-proto-comments]')
      await (await page.waitForSelector(pin))!.click()
      await page.waitForSelector(popover, { visible: true })
      await page.click('[data-proto-bar]')
      await page.waitForSelector(popover, { hidden: true })

      await page.click(pin)
      await page.keyboard.press('Escape')
      await page.waitForSelector(popover, { hidden: true, timeout: 1_500 })
      await page.click(pin)
      await page.focus(`${popover} textarea`)
      await page.keyboard.press('Escape')
      await page.waitForSelector(popover, { hidden: true })
      expect(await page.evaluate((pin) => document.activeElement?.matches(pin), pin)).toBe(true)
      await page.click(pin)
      await page.waitForSelector(popover, { visible: true })
      const { x, y } = await page.$eval('[data-proto-comment-surface]', (el) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.left + 25, y: rect.top + 50 }
      })
      await page.mouse.click(x, y)
      await page.waitForSelector(popover, { hidden: true })
      await page.mouse.click(x, y)
      await page.waitForSelector('textarea', { visible: true })
    })
  })
  describe('returning to a screen', () => {
    /* two hotspots on the start screen lead to the same screen, which has no
       Back of its own: the player's Back button takes the viewer back */
    const homeBody = (label: string) =>
      `<h1 id="label">${label}</h1>
       <button id="go" data-doop-on="click" data-doop-action="navigate:detail" data-doop-transition="push-left" data-doop-duration="120">Open</button>
       <button id="photo" data-doop-on="click" data-doop-action="navigate:detail" data-doop-transition="push-left" data-doop-duration="120">Photo</button>`
    const RETURN: Canvas = {
      ...CANVAS,
      frames: [frame('home', homeBody('v0')), frame('detail', '<button id="profile">Profile</button>', 500)],
    }

    /* the screen Back returned to is the only one up, drawn, and shows this HTML */
    async function shownAgain(label: string) {
      await page.waitForFunction(
        () => {
          const iframes = document.querySelectorAll<HTMLIFrameElement>('iframe[data-doop-proto-frame]')
          const wrapper = iframes[0]?.closest<HTMLElement>('[data-proto-screen]')
          return (
            iframes.length === 1 &&
            iframes[0]!.dataset.doopProtoFrame === 'home' &&
            !!wrapper &&
            getComputedStyle(wrapper).visibility === 'visible'
          )
        },
        { timeout: 3000 },
      )
      const home = await screen('home')
      await home.waitForFunction((want) => document.querySelector('#label')?.textContent === want, {}, label)
    }

    for (const synced of [false, true]) {
      it(`renders the screen Back returns to every time, edited meanwhile${synced ? ', with the browser history' : ''}`, async () => {
        await page.evaluate(
          (canvas, synced) => {
            window.seed(canvas)
            if (synced) window.playSynced('home')
            else window.play('home')
          },
          RETURN,
          synced,
        )
        for (const [round, hotspot] of ['#go', '#photo', '#go'].entries()) {
          const home = await screen('home')
          await clickUntil(home, hotspot, async () => (await current()) === 'DETAIL')
          await screen('detail')
          /* an agent edits the screen while it is off the stack */
          const label = `v${round + 1}`
          await page.evaluate((html) => window.editFrame('home', html), doc(homeBody(label)))
          await page.click('[aria-label="Back"]')
          await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'HOME')
          await shownAgain(label)
        }
      })
    }
  })

  /* A menu opened as an overlay is drawn scaled down when the player is too
     short for it. A pointer pressed where a link is drawn opens that link:
     the iframe's transform maps the press into the frame's own coordinates */
  it('opens the link a real pointer presses in a scaled overlay', async () => {
    const links = ['Home', 'Founders', 'Newsletter', 'Community', 'Marketplace', 'About']
    const tall = (f: Frame): Frame => ({ ...f, width: 390, height: 758 })
    const menu = links
      .map(
        (link) =>
          `<a id="${link}" style="display:block;height:110px" data-doop-on="click" data-doop-action="navigate:${link.toLowerCase()}">${link}</a>`,
      )
      .join('')
    const canvas: Canvas = {
      ...CANVAS,
      frames: [
        tall(frame('base', '<button id="burger" data-doop-on="click" data-doop-action="overlay:menu">Menu</button>')),
        tall(frame('menu', menu, 500)),
        ...links.map((link, i) => frame(link.toLowerCase(), `<button>${link}</button>`, 1000 + 500 * i)),
      ],
    }
    /* 704px of stage for a 758px menu: Fit and the overlay margin draw it below 1x */
    await page.setViewport({ width: 430, height: 800 })
    await page.evaluate((c) => {
      window.seed(c)
      window.play('base')
    }, canvas)
    for (const link of ['Founders', 'Community', 'Marketplace']) {
      const base = await screen('base')
      await clickUntil(base, '#burger', async () => !!(await page.$('[data-proto-overlay="menu"]')))
      const handle = (await page.waitForSelector('[data-proto-overlay="menu"] iframe'))!
      const content = await handle.contentFrame()
      await content.waitForSelector(`#${link}`)
      /* the overlay fades in once drawn; a press before its runtime is switched on is retried */
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector('[data-proto-overlay]')!).opacity === '1',
      )
      const scale = await handle.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a)
      expect(scale).toBeLessThan(0.95)
      const box = (await handle.boundingBox())!
      const at = await content.$eval(`#${link}`, (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      const want = link.toUpperCase()
      for (let attempt = 0; attempt < 20 && (await current()) !== want; attempt++) {
        if (!(await page.$('[data-proto-overlay="menu"]'))) break
        await page.mouse.click(box.x + at.x * scale, box.y + at.y * scale)
        await sleep(50)
      }
      expect(await current()).toBe(want)
      await page.click('[aria-label="Back"]')
      await page.waitForFunction(() => document.querySelector('[data-proto-current]')?.textContent === 'BASE')
    }
  })
})
