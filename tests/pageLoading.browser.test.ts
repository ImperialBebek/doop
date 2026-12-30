import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { pageOpened, prepareCanvasPage } from './canvasPageFixture'
import type { ClientMessage, Frame, ServerMessage, WireCanvas, WireFrame } from '../shared/types'

declare global {
  interface Window {
    room: { sent: ClientMessage[]; deliver: (message: ServerMessage) => void }
    openPage: (pageId: string) => void
    flyTo: (frameId: string) => void
    camera: () => { x: number; y: number; zoom: number }
    passCoverLimit: () => void
    coveredAgain: boolean
    appeared: { densities: string[]; swaps: number }
    loadingState: () => {
      activePageId: string
      stalePages: string[]
      selectedId: string | null
      selectedElement: { frameId: string; selector: string } | null
      frames: Record<string, string>
    }
  }
}

type Init = Extract<ServerMessage, { type: 'init' }>

/* The editor holds one page's frame HTML at a time from the room: `init`
   carries the opening page's, a page opened later is asked for with
   `page:load` and shown once `page:frames` brings it, never from a blank or
   stale copy. The room is played by the test (tests/fixtures/pageLoading.html). */

const frame = (id: string, pageId: string, html: string): Frame => ({
  id,
  canvasId: 'c',
  pageId,
  name: id,
  x: 0,
  y: 0,
  width: 200,
  height: 200,
  html,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'User',
})

const home = frame('home', 'first', '<h1>Home</h1>')
const target = frame('target', 'second', '<h1 id="one" data-doop-id="one000">One</h1>')

/** The canvas as the room's init sends it: HTML only on `loaded` pages. */
function wireCanvas(loaded: string[], all: Frame[] = [home, target]): WireCanvas {
  const frames: WireFrame[] = all.map(({ html, ...meta }) => (loaded.includes(meta.pageId!) ? { ...meta, html } : meta))
  return {
    id: 'c',
    name: 'Design',
    pages: [
      { id: 'first', name: 'Main' },
      { id: 'second', name: 'Exploration' },
    ],
    frames,
    createdAt: 0,
    updatedAt: 0,
    role: 'edit',
  }
}

describe.skipIf(!findBrowserPath())('pages loaded from the room', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1200, height: 800 })
    /* a page opens after 8 s with what it has (LIMIT_MS in usePageCover.ts): here only when a test says that they have
       passed, so that a slow machine does not open it early */
    await page.evaluateOnNewDocument(() => {
      const later = window.setTimeout
      const held: (() => void)[] = []
      const setTimeout = (run: () => void, ms?: number) => (ms === 8000 ? held.push(run) && 0 : later(run, ms))
      Object.assign(window, { setTimeout })
      window.passCoverLimit = () => {
        if (!held.length) throw new Error('No limit of 8 s is running')
        for (const run of held.splice(0)) run()
      }
    })
  })

  async function joinRoom(query: string) {
    await page.goto(fixtureUrl(`pageLoading.html${query}`))
    await page.waitForFunction(() => window.room?.sent.some((message) => message.type === 'join'))
    return page.evaluate(() => window.room.sent.find((message) => message.type === 'join'))
  }

  async function deliverCanvas(loaded: string[], frames?: Frame[], frameViews?: Init['frameViews']) {
    await page.evaluate(
      (canvas, loadedPageIds, frameViews) =>
        window.room.deliver({
          type: 'init',
          canvas,
          loadedPageIds,
          frameViews,
          presences: [],
          activity: [],
          tasks: [],
          feedback: [],
          comments: [],
          decisions: [],
          proposals: [],
          selfColor: '#000',
          serverBuild: 'dev',
        }),
      wireCanvas(loaded, frames),
      loaded,
      frameViews,
    )
  }

  async function open(query: string, loaded: string[], frames?: Frame[]) {
    const join = await joinRoom(query)
    await deliverCanvas(loaded, frames)
    return join
  }

  const pageLoads = () =>
    page.evaluate(() => window.room.sent.flatMap((message) => (message.type === 'page:load' ? [message.pageId] : [])))

  async function deliverPage(pageId: string, frames: Frame[]) {
    await page.evaluate(
      (pageId, frames) => window.room.deliver({ type: 'page:frames', pageId, frames }),
      pageId,
      frames,
    )
  }

  it('distinguishes a slow join from a ready, empty canvas', async () => {
    await joinRoom('')
    await page.waitForSelector('[data-page-loading]', { visible: true })
    expect(await page.$eval('[data-page-loading]', (el) => el.textContent)).toBe('Loading canvas…')
    /* The stage is inert. Send the click anyway to verify the tool stays off. */
    await page.click('button[aria-label="Frame"]', { checkCoverage: false })
    await page.keyboard.press('f')
    expect(await page.$('[data-drawing-hint]')).toBeNull()
    expect(await page.$eval('.stage', (el) => el.hasAttribute('inert'))).toBe(true)

    await deliverCanvas([], [])
    await page.waitForSelector('[data-page-loading]', { hidden: true })
    expect(await page.$eval('.stage', (el) => el.hasAttribute('inert'))).toBe(false)
    await page.keyboard.press('f')
    await page.waitForSelector('[data-drawing-hint]')
  })

  it('only offers to add the first frame once the Layers panel knows the page is empty', async () => {
    await prepareCanvasPage(page)
    await page.goto(fixtureUrl('canvasPage.html'))
    await page.waitForSelector('[data-page-loading]')
    const add = 'button[aria-label="New frame"]'
    expect(await page.$eval('[role="tree"]', (el) => el.textContent)).not.toContain('No frames yet')
    expect(await page.$eval(add, (el) => el.hasAttribute('disabled'))).toBe(true)

    await page.evaluate(() => window.canvasPageHarness.seed([]))
    await page.waitForSelector('[data-slot="pages-panel"]')
    expect(await page.$eval('[role="tree"]', (el) => el.textContent)).toContain('No frames yet')
    expect(await page.$eval(add, (el) => el.hasAttribute('disabled'))).toBe(false)
  })

  it('keeps the opening message while the first page is still on its way', async () => {
    await joinRoom('')
    await page.waitForSelector('[data-page-loading]')
    await deliverCanvas([])
    await page.waitForFunction(() => window.room.sent.some((message) => message.type === 'page:load'))
    expect(await page.$eval('[data-page-loading]', (el) => el.textContent)).toBe('Loading canvas…')
    await deliverPage('first', [home])
    await page.waitForSelector('iframe[title="home"]')
    await page.waitForSelector('[data-page-loading]', { hidden: true })
  })

  it('asks for another page when it opens, and shows it once its frames arrive', async () => {
    const join = await open('', ['first'])
    expect(join).toMatchObject({ type: 'join', canvasId: 'c' })
    await page.waitForSelector('iframe[title="home"]')
    await pageOpened(page)
    expect(await pageLoads()).toEqual([])

    await page.evaluate(() => window.openPage('second'))
    await page.waitForFunction(() => window.room.sent.some((message) => message.type === 'page:load'))
    expect(await pageLoads()).toEqual(['second'])
    /* nothing of the page is drawn from HTML this browser does not have; the stage says it is on its way */
    expect(await page.$('iframe[title="target"]')).toBeNull()
    await page.waitForSelector('[data-page-loading]')
    expect(await page.$eval('[data-page-loading]', (el) => el.textContent)).toBe('Loading page…')

    await deliverPage('second', [target])
    await page.waitForSelector('iframe[title="target"]')
    await page.waitForSelector('[data-page-loading]', { hidden: true })
    expect((await page.evaluate(() => window.loadingState())).frames.target).toBe(target.html)

    /* back and forth again: both pages are held now, nothing more is asked for */
    await page.evaluate(() => window.openPage('first'))
    await page.waitForSelector('iframe[title="home"]')
    await page.evaluate(() => window.openPage('second'))
    await page.waitForSelector('iframe[title="target"]')
    expect(await pageLoads()).toEqual(['second'])
    await page.waitForSelector('[data-page-loading]', { hidden: true })
  })

  it('reads a held page again after the room sent one of its frames without HTML', async () => {
    await open('', ['first'])
    await page.waitForSelector('iframe[title="home"]')
    await page.evaluate(() => window.openPage('second'))
    await deliverPage('second', [target])
    await page.waitForSelector('iframe[title="target"]')
    await page.evaluate(() => window.openPage('first'))
    await page.waitForSelector('iframe[title="home"]')

    /* an edit made while this browser held the page but the room could not send its HTML */
    const { html: _html, ...meta } = { ...target, name: 'target', updatedAt: 5 }
    await page.evaluate(
      (frame) =>
        window.room.deliver({ type: 'frame:updated', frame, actor: { name: 'Ada', kind: 'user', color: '#f00' } }),
      meta,
    )
    await page.waitForFunction(() => window.loadingState().stalePages.includes('second'))
    await page.evaluate(() => window.openPage('second'))
    await page.waitForFunction(() => window.room.sent.filter((message) => message.type === 'page:load').length === 2)
    expect(await page.$('iframe[title="target"]')).toBeNull()
    await deliverPage('second', [{ ...target, html: '<h1>Edited</h1>', updatedAt: 5 }])
    await page.waitForSelector('iframe[title="target"]')
    expect((await page.evaluate(() => window.loadingState())).frames.target).toBe('<h1>Edited</h1>')
  })

  it('opens an element link to a page this browser has not read yet', async () => {
    await open('', ['first'])
    await page.waitForSelector('iframe[title="home"]')
    await page.evaluate(() => {
      history.pushState(null, '', '?frame=target&element=one000')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await page.waitForFunction(() => window.loadingState().activePageId === 'second')
    await page.waitForFunction(() => window.room.sent.some((message) => message.type === 'page:load'))
    await deliverPage('second', [target])
    await page.waitForFunction(() => window.loadingState().selectedElement?.selector === '#one')
    expect((await page.evaluate(() => window.loadingState())).selectedId).toBe('target')
  })

  it('asks the room, on joining, for the page the link opens on', async () => {
    const join = await open('?frame=target&element=one000', ['second'])
    expect(join).toMatchObject({ frameId: 'target' })
    await page.waitForFunction(() => window.loadingState().selectedElement?.selector === '#one')
    expect(await pageLoads()).toEqual([])
  })

  it('flies to a frame on a page this browser has not read, and stays on it when the page arrives', async () => {
    const far = { ...frame('far', 'second', '<h1>Far</h1>'), x: 3000, y: 2000 }
    await open('', ['first'], [home, far])
    await page.waitForSelector('iframe[title="home"]')
    const before = await page.evaluate(() => window.camera())

    await page.evaluate(() => window.flyTo('far'))
    await page.waitForFunction(() => window.room.sent.some((message) => message.type === 'page:load'))
    /* the camera glides to the frame's box while its HTML is on its way */
    await new Promise((resolve) => setTimeout(resolve, 900))
    const flown = await page.evaluate(() => window.camera())
    expect(flown).not.toEqual(before)

    await deliverPage('second', [far])
    await page.waitForSelector('iframe[title="far"]')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await page.evaluate(() => window.camera())).toEqual(flown)
  })

  it('shows the designs at the density of the zoom it opens at, with no change of it to come', async () => {
    await joinRoom('')
    await page.evaluate(() => {
      window.appeared = { densities: [], swaps: 0 }
      const stage = document.querySelector<HTMLElement>('.stage')!
      const scoped = stage as { startViewTransition?: (update: () => void) => ViewTransition }
      const start = scoped.startViewTransition
      if (start)
        scoped.startViewTransition = (update) => {
          window.appeared.swaps++
          return start.call(stage, update)
        }
      new MutationObserver((_, observer) => {
        if (document.querySelector('[data-page-cover]')) return
        observer.disconnect()
        const designs = document.querySelectorAll<HTMLIFrameElement>('.world iframe')
        window.appeared.densities = [...designs].map((iframe) => iframe.style.zoom)
      }).observe(stage, { childList: true })
    })
    /* side by side they are fitted at 125% */
    await deliverCanvas(['first'], [home, { ...frame('beside', 'first', '<h1>Beside</h1>'), x: 300 }])
    await pageOpened(page)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect((await page.evaluate(() => window.camera())).zoom).toBe(1.25)
    expect(await page.evaluate(() => window.appeared)).toEqual({ densities: ['2', '2'], swaps: 0 })
  })

  describe('read a few frames at a time', () => {
    /* two rows of seven are in view when the page is fitted: more than one read brings */
    const inView = Array.from({ length: 14 }, (_, i) => ({
      ...frame(`f${i}`, 'first', `<h1>Design ${i}</h1>`),
      x: (i % 7) * 240,
      y: Math.floor(i / 7) * 240,
    }))
    /** head scripts that do not load yet, by file */
    const scripts = new Map<string, Promise<void>>()
    beforeEach(() => scripts.clear())
    /** Keeps a head script from loading, and the designs with it from being painted, until the answer is called. */
    function hold(file: string) {
      let release = () => {}
      scripts.set(file, new Promise<void>((resolve) => (release = resolve)))
      return release
    }
    const scripted = (file: string) =>
      `<html><head><script src="${fixtureUrl(file)}"></script></head><body><h1>Styled</h1></body></html>`
    /** Until the design is painted, or is there but kept from it. A wait, since a question put to a document that is
     *  just being replaced is never answered. */
    async function shows(title: string, painted: boolean) {
      const design = await (await page.waitForSelector(`iframe[title="${title}"]`))!.contentFrame()
      const opacity = painted ? '1' : '0'
      await design.waitForFunction((o) => getComputedStyle(document.documentElement).opacity === o, {}, opacity)
    }
    const covered = () => page.evaluate(() => !!document.querySelector('[data-page-cover]'))
    const uncovered = () => page.waitForFunction(() => !document.querySelector('[data-page-cover]'))
    const mounted = () => page.$$eval('[data-frame-home]', (homes) => homes.length)

    type Answers = (read: number, ids: string[]) => Promise<void> | undefined
    /** Opens the page with its frames read over HTTP. `answers` says when a read is answered, by its number and
     *  the frames it asks for. */
    async function openByReads(frames: Frame[], answers: Answers, query = '') {
      await page.setRequestInterception(true)
      let reads = 0
      page.on('request', (request) => {
        const url = new URL(request.url())
        const file = url.pathname.split('/').at(-1)!
        if (file.startsWith('held'))
          return void Promise.resolve(scripts.get(file))
            .then(() => request.respond({ contentType: 'text/javascript', body: '' }))
            .catch(() => {})
        if (!url.pathname.endsWith('/frame-views')) return void request.continue()
        const ids = url.searchParams.getAll('frameId')
        const views = ids.map((id) => {
          const { html, updatedAt } = frames.find((f) => f.id === id)!
          return { frameId: id, kind: 'expanded', html, updatedAt, rendered: 0 }
        })
        const body = JSON.stringify({ version: 1, views })
        const respond = () => request.respond({ status: 200, contentType: 'application/json', body }).catch(() => {})
        void Promise.resolve(answers(++reads, ids)).then(respond)
      })
      await joinRoom(query)
      await deliverCanvas([], frames, { mode: 'source', version: 1 })
    }

    it('keeps the page out of sight until every design in view is drawn', async () => {
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      await openByReads(inView, (read) => (read > 1 ? held : undefined))
      await page.waitForFunction(() => document.querySelectorAll('[data-frame-home]').length === 12)
      await page.waitForSelector('[data-page-loading]')
      expect(await page.$eval('.stage', (el) => el.hasAttribute('inert'))).toBe(true)
      expect(await covered()).toBe(true)

      release()
      await uncovered()
      expect(await mounted()).toBe(14)
      expect(await page.$('[data-frame-pending]')).toBeNull()
      expect(await page.$('[data-page-loading]')).toBeNull()
      expect(await page.$eval('.stage', (el) => el.hasAttribute('inert'))).toBe(false)
    })

    it('waits for a design whose head script keeps it from being painted', async () => {
      const release = hold('held.js')
      await openByReads([{ ...home, html: scripted('held.js') }], () => undefined)
      await shows('home', false)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await covered()).toBe(true)

      release()
      await uncovered()
      await shows('home', true)
    })

    it('covers a page again on the way back from one that had not opened yet', async () => {
      const never = new Promise<void>(() => {})
      await openByReads([{ ...home, html: scripted('held.js') }, target], (_, ids) =>
        ids.includes('target') ? never : undefined,
      )
      await uncovered()
      await page.evaluate(() => window.openPage('second'))
      await page.waitForFunction(() => !document.querySelector('iframe[title="home"]'))
      expect(await covered()).toBe(true)

      const release = hold('held.js')
      await page.evaluate(() => window.openPage('first'))
      await shows('home', false)
      expect(await covered()).toBe(true)

      release()
      await uncovered()
      await shows('home', true)
    })

    it('waits for the designs a zoom out brings into view meanwhile', async () => {
      const release = hold('held.js')
      const releaseBeside = hold('heldBeside.js')
      const beside = { ...frame('beside', 'first', scripted('heldBeside.js')), x: 1500 }
      await openByReads([{ ...home, html: scripted('held.js') }, beside], () => undefined, '?frame=home')
      await shows('home', false)
      /* by the camera: a design out of view has its iframe elsewhere */
      const inSight = async () => {
        const { x, zoom } = await page.evaluate(() => window.camera())
        return x + (beside.x + beside.width) * zoom < 1200
      }
      expect(await inSight()).toBe(false)
      /* past the moment the cover asked the designs then in view */
      await new Promise((resolve) => setTimeout(resolve, 300))
      for (let i = 0; i < 12 && !(await inSight()); i++) await page.click('button[aria-label="Zoom out"]')
      expect(await inSight()).toBe(true)

      release()
      await shows('home', true)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await covered()).toBe(true)

      releaseBeside()
      await uncovered()
      await shows('beside', true)
    })

    it('shows the page while designs out of view are still on their way, and keeps it in view on a rejoin', async () => {
      const held = new Promise<void>(() => {})
      const away = { ...frame('away', 'first', '<h1>Away</h1>'), y: 90_000 }
      await openByReads([...inView.slice(0, 12), away], (read) => (read > 1 ? held : undefined), '?frame=f0')
      await uncovered()
      expect(await mounted()).toBe(12)
      expect(await page.$('[data-frame-pending="away"]')).not.toBeNull()

      await page.evaluate(() => {
        window.coveredAgain = false
        new MutationObserver(() => {
          window.coveredAgain ||= !!document.querySelector('[data-page-cover]')
        }).observe(document.body, { childList: true, subtree: true })
      })
      await deliverCanvas([], [...inView.slice(0, 12), away], { mode: 'source', version: 1 })
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await page.evaluate(() => window.coveredAgain)).toBe(false)
    })

    it('shows what it has when a design does not come', async () => {
      const held = new Promise<void>(() => {})
      await openByReads(inView, (read) => (read > 1 ? held : undefined))
      await page.waitForFunction(() => document.querySelectorAll('[data-frame-home]').length === 12)
      expect(await covered()).toBe(true)

      await page.evaluate(() => window.passCoverLimit())
      await uncovered()
      expect(await mounted()).toBe(12)
      expect(await page.$$('[data-frame-pending]')).toHaveLength(2)
      expect(await page.$eval('.stage', (el) => el.hasAttribute('inert'))).toBe(false)
    })
  })
})
