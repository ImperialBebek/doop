import { execFile } from 'node:child_process'
import { cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import puppeteer, { type Browser, type ElementHandle, type Frame, type Page, type Permission } from 'puppeteer-core'
import { preview, type ProxyOptions } from 'vite'
import { afterAll, afterEach, beforeAll, expect, inject } from 'vitest'
import { findBrowserPath, launchBrowser } from '../server/render/screenshot.ts'

/**
 * Shared rig for the tests that drive a real Chromium: ONE browser and ONE
 * server for the fixtures, started by tests/globalSetup.browser.ts before any
 * worker runs.
 *
 * The server hands out a production build of the fixtures (and of the app's
 * own index.html), made by tests/fixtures.vite.config.ts once per run, and
 * kept between local runs while nothing it is made from changes. A page
 * is a few bundled files, so a load costs much the same on a 2-vCPU CI runner
 * as it does here, and it is the code that ships. A dev server would serve
 * the app as hundreds of unbundled modules, a second or two per load on CI,
 * and its live-reload client gives a stalled load up for a lost server and
 * never recovers the page.
 *
 * Chrome's cold start (30s+ on a fresh VM, past puppeteer's launch timeout)
 * and the build are paid once, outside any test timeout, and each file gets a
 * fresh browser context (its own cookies and storage, and its own window, so
 * its pages stay visible and focused) on the warm browser.
 */

declare module 'vitest' {
  interface ProvidedContext {
    /** null when no Chromium is installed; unset outside the browser projects
     *  (vite.config.ts), which only take files named *.browser.test.ts */
    browserRig?: { wsEndpoint: string; fixtureOrigin: string; builtDir: string } | null
  }
}

const FIXTURES = 'tests/fixtures'

/** Chrome's first start on a fresh CI VM reads its binary and builds font
 *  caches from a cold disk; that has taken well over puppeteer's 30s. */
const COLD_START_MS = 180_000

/** A fixture load is a handful of bundled files, well under a second. Files
 *  set a tight default timeout for their UI waits (5s), which puppeteer would
 *  also apply to navigation; loads get their own, roomier bound for a runner
 *  that stalls. */
const NAVIGATION_TIMEOUT_MS = 30_000

/** The tabs of one browser context share a renderer process, and with it the compiled code of the
 *  app: a test still gets a tab nothing has touched, and its page loads in about half the time.
 *  `openBrowser` keeps one tab open per context so the process outlives each test's own. */
const SHARED_PROCESS = ['--process-per-site']

/** The bound on one UI wait (waitForSelector, waitForFunction, a locator
 *  click) when a file sets none of its own: shorter than the 30s test
 *  timeout, so a wait that never comes true fails on its own line with the
 *  condition it was waiting for, instead of the whole test timing out with
 *  nothing but its title. */
const STEP_TIMEOUT_MS = 15_000

/**
 * Build every fixture and the app into `dir`, outside the tree (the run's
 * setup picks it and keeps it between local runs: keptBuild() in
 * tests/globalSetup.server.ts). Vite runs as its own process because a
 * production build is decided by NODE_ENV, which vitest has already set to
 * `test` in this one. What the fixtures fetch by path at run time (a
 * stylesheet, an image) is not part of the bundle, so those files are copied
 * next to the built pages.
 */
export async function buildFixtures(dir: string): Promise<void> {
  await promisify(execFile)(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'build', '--config', 'tests/fixtures.vite.config.ts', '--outDir', dir],
    { env: { ...process.env, NODE_ENV: 'production' } },
  )
  cpSync(FIXTURES, path.join(dir, FIXTURES), {
    recursive: true,
    filter: (source) => !/\.(html|ts)$/.test(source),
  })
}

export interface BuiltServer {
  /** without a trailing slash */
  origin: string
  close(): Promise<void>
}

/**
 * Serve the built pages. The shared fixture server answers only the files
 * that exist. A test that puts the app in front of a real backend starts its
 * own with `proxy`, and that one also answers every app route with
 * index.html, as the production server does.
 */
export async function serveBuilt(
  proxy?: Record<string, ProxyOptions>,
  builtDir = browserRig().builtDir,
): Promise<BuiltServer> {
  const server = await preview({
    configFile: false,
    logLevel: 'error',
    appType: proxy ? 'spa' : 'mpa',
    build: { outDir: builtDir },
    preview: { port: 0, proxy },
  })
  return {
    origin: server.resolvedUrls!.local[0]!.replace(/\/$/, ''),
    close: () => server.close(),
  }
}

export interface BrowserRig {
  wsEndpoint: string
  fixtureOrigin: string
  builtDir: string
  close(): Promise<void>
}

/** Launch the browser and serve the fixtures `built` builds (or finds built),
 *  then load one page so the browser's first render is behind it before tests
 *  start. The built folder is the caller's to remove. */
export async function startBrowserRig(built: () => Promise<string>): Promise<BrowserRig | null> {
  if (!findBrowserPath()) return null
  const [launched, building] = await Promise.allSettled([
    launchBrowser(COLD_START_MS, undefined, { args: SHARED_PROCESS }),
    built(),
  ])
  const browser = launched.status === 'fulfilled' ? launched.value : null
  const builtDir = building.status === 'fulfilled' ? building.value : null
  let server: BuiltServer | null = null
  const close = async () => {
    await browser?.close()
    await server?.close()
  }
  try {
    if (!browser || !builtDir)
      throw launched.status === 'rejected' ? launched.reason : (building as PromiseRejectedResult).reason
    server = await serveBuilt(undefined, builtDir)
    const fixtureOrigin = `${server.origin}/`
    await warmBrowser(browser, fixtureOrigin)
    return { wsEndpoint: browser.wsEndpoint(), fixtureOrigin, builtDir, close }
  } catch (error) {
    /* a half-started rig must not leave a Chromium or a server holding the run open */
    await close()
    throw error
  }
}

/** A fresh Chrome's first page starts a renderer and fills its font and code
 *  caches; one load here keeps that out of the first test's timeout. */
async function warmBrowser(browser: Browser, origin: string): Promise<void> {
  const context = await browser.createBrowserContext()
  try {
    const page = await context.newPage()
    await page.goto(`${origin}${FIXTURES}/drawing.html`, { waitUntil: 'load', timeout: COLD_START_MS })
  } finally {
    await context.close()
  }
}

/** Where a test writes a screenshot for a person to look at: the system's temp directory (`/tmp`
 *  on Linux), which exists on every platform, where a literal `/tmp` does not on Windows. */
export function screenshotPath(name: string): string {
  return path.join(tmpdir(), name)
}

/** What a test file drives: pages in its own context of the shared browser. */
export interface TestBrowser {
  newPage(): Promise<Page>
  /** grants this file's context the permissions on the fixture origin */
  grantPermissions(permissions: Permission[]): Promise<void>
  /** closes this file's context and lets go of the shared browser (which keeps running) */
  close(): Promise<void>
}

/** The run's shared Chromium and built fixtures (tests/globalSetup.browser.ts). */
export function browserRig(): { wsEndpoint: string; fixtureOrigin: string; builtDir: string } {
  const provided = inject('browserRig')
  if (provided === undefined)
    throw new Error(
      'no browser rig in this project: a test file that drives Chromium must be named *.browser.test.ts (see vite.config.ts)',
    )
  if (!provided) throw new Error('no browser rig: tests/globalSetup.browser.ts found no Chromium')
  return provided
}

export async function openBrowser(): Promise<TestBrowser> {
  const { wsEndpoint, fixtureOrigin } = browserRig()
  const browser = await puppeteer.connect({ browserWSEndpoint: wsEndpoint })
  const context = await browser.createBrowserContext()
  /* stays open until the context closes, so the shared process does too (SHARED_PROCESS) */
  try {
    const keeper = await context.newPage()
    await keeper.goto(`${fixtureOrigin}${FIXTURES}/iframe.html`, { timeout: NAVIGATION_TIMEOUT_MS })
  } catch (error) {
    await context.close().catch(() => {})
    await browser.disconnect()
    throw error
  }
  return {
    async newPage() {
      const page = await context.newPage()
      page.setDefaultTimeout(STEP_TIMEOUT_MS)
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
      /* a renderer Chromium lost takes its page with it, and every later wait
         on that page only times out: say so once, where the log can be read */
      page.on('error', (error) => {
        process.stderr.write(`[browser] Chromium lost the tab at ${page.url()}: ${String(error)}\n`)
      })
      /* files running side by side each have a window in the one browser, and
         only one window holds the focus at a time: a page that lost it stops
         moving focus between its iframes. Emulated focus keeps every page
         focused, as it was alone in its own browser. */
      const session = await page.createCDPSession()
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      /* the blank document a tab in the shared process starts with sometimes never gets Puppeteer's
         script context, and a test that writes into it (`setContent`) then waits for one until it
         times out; a document the tab loads always gets it */
      await page.goto('about:blank')
      /* DOOP_TEST_CPU_THROTTLE=6 slows the page's main thread the way a busy
         CI runner does, for chasing a race locally */
      const rate = Number(process.env.DOOP_TEST_CPU_THROTTLE ?? '0')
      if (rate > 1) await session.send('Emulation.setCPUThrottlingRate', { rate })
      return page
    },
    grantPermissions: (permissions) => context.overridePermissions(fixtureOrigin, permissions),
    async close() {
      await context.close()
      await browser.disconnect()
    },
  }
}

/** What `pagePerTest` hands a file: a way to open this test's page. */
export interface TestPages {
  /** a new page for the running test (most tests open one; a test about two
   *  people opens a second), closed when the test ends */
  open(): Promise<Page>
}

/**
 * A page of its own for every test in the file. Call it once inside the
 * file's `describe`, then open the page in `beforeEach`:
 *
 *     const pages = pagePerTest()
 *     beforeEach(async () => {
 *       page = await pages.open()
 *       await page.goto(fixtureUrl('drawing.html'))
 *     })
 *
 * One page for a whole file made every test depend on the ones before it. A
 * page load that stalled on a CI runner left the page unusable, so each later
 * test's setup timed out too: one stall failed forty tests. A request still in
 * flight when a test ended arrived during the next one and was counted as its
 * own. A page that ends with its test takes both with it: its requests stop
 * when it closes, and the next test starts on a page nothing has touched.
 *
 * A file whose tests need clipboard or other permissions passes them here;
 * they are granted once, to the file's browser context.
 */
export function pagePerTest(options: { permissions?: Permission[] } = {}): TestPages {
  let browser: TestBrowser | undefined
  let opened: Page[] = []
  /** the pages of this test Chromium gave up on, and why */
  let lost = new Map<Page, string>()

  beforeAll(async () => {
    browser = await openBrowser()
    if (options.permissions) await browser.grantPermissions(options.permissions)
  }, 60_000)

  afterEach(async () => {
    const pages = opened
    const crashed = lost
    opened = []
    lost = new Map()
    /* a page Chromium lost can no longer be closed politely (closing the
       context at the end of the file takes it); every other page of the test
       still closes here, so nothing of it runs on into the next test */
    await Promise.all(pages.filter((page) => !page.isClosed() && !crashed.has(page)).map((page) => page.close()))
    expect([...crashed.values()], 'Chromium lost a page during this test').toEqual([])
  })

  afterAll(async () => {
    await browser?.close()
  })

  return {
    async open() {
      if (!browser) throw new Error('pagePerTest: open() runs inside a test or its beforeEach')
      const page = await browser.newPage()
      page.on('error', (error) => lost.set(page, String(error)))
      opened.push(page)
      return page
    },
  }
}

export function elementRect(element: Element) {
  const { x, y, width, height, top, right, bottom, left } = element.getBoundingClientRect()
  return { x, y, width, height, top, right, bottom, left }
}

export function fixtureUrl(file: string): string {
  return `${browserRig().fixtureOrigin}${FIXTURES}/${file}`
}

/*
 * Waits on what a frame document says instead of a fixed pause. A frame's
 * runtime handles its messages in order, and what it posts to the page's
 * window reaches the page in the order it posted it, so an answer to a request
 * sent now comes after everything the frame posted to the window before: the
 * replies to what the page asked earlier, and what the frame reported on its
 * own. What the frame sends over the editor's private port (text-edit saves,
 * relayed keys, `settled`) is a separate channel, not ordered against these.
 */

/** For fixtures with every frame on screen. While Chromium captures the stage
 *  to sharpen the frames, a pointer event can hit the stage instead of its
 *  contents. Wait for the new density as well as the end of the transition,
 *  since the transition may not have started when the frames first appear. */
export async function waitForFrameZoom(page: Page, frameCount: number): Promise<void> {
  await page.waitForFunction(
    (count) => {
      const stage = document.querySelector<HTMLElement>('.stage')!
      const density = Math.ceil(Number(stage.style.getPropertyValue('--zoom')))
      const docs = [...document.querySelectorAll<HTMLIFrameElement>('iframe[data-doop-frame]')]
      return (
        docs.length === count &&
        docs.every((el) => Number(el.style.zoom || 1) === density) &&
        !stage.matches(':active-view-transition')
      )
    },
    { timeout: 10_000 },
    frameCount,
  )
}

/** Two animation frames in the page: React has committed the last change and run its effects. */
export function nextFrames(page: Page): Promise<void> {
  return page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}

/**
 * Resolves once the frame document in `iframe` (a CSS selector) has answered a
 * read-only request, with two animation frames on either side: the ones before
 * let the page send what the last change asks of the frame, the ones after let
 * it draw what came back. For a check that nothing (more) came of an action.
 */
export async function frameBarrier(page: Page, iframe = 'iframe'): Promise<void> {
  await nextFrames(page)
  await page.evaluate(async (selector) => {
    const win = document.querySelector<HTMLIFrameElement>(selector)?.contentWindow
    if (!win) throw new Error(`frameBarrier: no frame at ${selector}`)
    const reqId = `barrier-${Math.random().toString(36).slice(2)}`
    await new Promise<void>((resolve, reject) => {
      /* the runtime answers with the root's fill and changes nothing; a document still loading has
         no runtime listening yet, so the request goes again until one answers */
      const ask = () => win.postMessage({ type: 'doop:root-fill', reqId }, '*')
      const again = setInterval(ask, 50)
      const giveUp = setTimeout(() => {
        done()
        reject(new Error(`frameBarrier: the frame at ${selector} never answered`))
      }, 10_000)
      function done() {
        clearInterval(again)
        clearTimeout(giveUp)
        removeEventListener('message', answered)
      }
      function answered(event: MessageEvent) {
        if (event.source !== win || (event.data as { reqId?: unknown } | null)?.reqId !== reqId) return
        done()
        resolve()
      }
      addEventListener('message', answered)
      ask()
    })
  }, iframe)
  await nextFrames(page)
}

declare const window: typeof globalThis.window & Record<`probeAnswer-${string}`, Promise<void>>

/**
 * Arms a wait for the next hit-test answer (`doop:probe-result`) from the
 * frame in `iframe`: a click picks what is under it with a probe once its
 * double-click wait is over. Arm it before the click; the function it returns
 * resolves two animation frames after the page has taken the answer.
 */
export async function nextProbeAnswer(page: Page, iframe: string): Promise<() => Promise<void>> {
  const key = `probeAnswer-${Math.random().toString(36).slice(2)}` as const
  await page.evaluate(
    (selector, key) => {
      const win = document.querySelector<HTMLIFrameElement>(selector)?.contentWindow
      if (!win) throw new Error(`nextProbeAnswer: no frame at ${selector}`)
      /* added after the app's own listener, so the app has the answer first */
      window[key] = new Promise<void>((resolve) => {
        addEventListener('message', function answered(event) {
          if (event.source !== win || (event.data as { type?: unknown } | null)?.type !== 'doop:probe-result') return
          removeEventListener('message', answered)
          resolve()
        })
      })
    },
    iframe,
    key,
  )
  return async () => {
    await page.evaluate((key) => window[key], key)
    await nextFrames(page)
  }
}

/**
 * The document of the canvas frame in text editing (the one titled `title`,
 * when given). The canvas outlines the edited text once the frame has started
 * the edit and reported the element it is in, so by then its edit style is in.
 */
export async function editingFrame(page: Page, title?: string): Promise<Frame> {
  const found = await page.waitForFunction(
    (title) => {
      for (const outline of document.querySelectorAll('[data-editing-outline]')) {
        /* the outline is drawn over the frame, beside its document: up to the frame that holds both */
        let host = outline.parentElement
        while (host && !host.querySelector('iframe')) host = host.parentElement
        const iframe = host?.querySelector('iframe')
        if (iframe && (title === null || iframe.title === title)) return iframe
      }
      return null
    },
    {},
    title ?? null,
  )
  const iframe = found.asElement() as ElementHandle<HTMLIFrameElement> | null
  if (!iframe) throw new Error('editingFrame: no frame under the editing outline')
  const frame = await iframe.contentFrame()
  if (!(await frame.$('style[data-v-edit]'))) throw new Error('editingFrame: the outlined frame is not in text editing')
  return frame
}
