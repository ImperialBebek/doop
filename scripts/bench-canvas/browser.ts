/* The bench's Chrome and what it does in the editor's page: a real window (not headless, so the GPU composites as
   people see it), frames out of process as Chrome, Edge and the desktop apps run them, no network but the
   loopback, and input sent as real input events at 60 Hz. */
import { rmSync } from 'node:fs'
import path from 'node:path'
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core'
import { findBrowserPath } from '../../server/render/screenshot.ts'
import { WORK_DIR } from './builds.ts'

export const WINDOW = { width: 1600, height: 1000 }
const STEP_MS = 1000 / 60
/** one profile, emptied at every launch: each run starts from a fresh browser, and none are left behind */
const PROFILE = path.join(WORK_DIR, 'profile')

export async function launch({ isolateSandboxedIframes = true } = {}): Promise<Browser> {
  const executablePath = findBrowserPath()
  if (!executablePath) throw new Error('No Chrome found: set CHROME_PATH')
  /* puppeteer's defaults switch IsolateSandboxedIframes off, which runs every frame in the editor's own
     process: not what users get, and it changes the numbers completely */
  const defaults = (await puppeteer.defaultArgs({ headless: false })).map((arg) => {
    if (!arg.startsWith('--disable-features=')) return arg
    const off = arg.slice('--disable-features='.length).split(',')
    const kept = isolateSandboxedIframes ? off.filter((f) => f !== 'IsolateSandboxedIframes') : off
    return `--disable-features=${[...kept, 'CalculateNativeWinOcclusion'].join(',')}`
  })
  rmSync(PROFILE, { recursive: true, force: true })
  return puppeteer.launch({
    executablePath,
    headless: false,
    defaultViewport: null,
    protocolTimeout: 600_000,
    ignoreDefaultArgs: true,
    args: [
      ...defaults.filter((arg) => arg !== 'about:blank'),
      `--user-data-dir=${PROFILE}`,
      `--window-size=${WINDOW.width},${WINDOW.height}`,
      '--window-position=0,0',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      /* every name but the loopback fails at once: a frame that still names the network fails the same way
         on every run */
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ],
  })
}

export interface Probe {
  /** rAF timestamps of the editor's page, epoch ms */
  raf: number[]
  /** where the world is on screen, recorded whenever it moves: `x`, `y` the screen position of the world's
   *  origin, `scale` screen px per design px, `search` the URL's query (it names the page) */
  camera: { t: number; x: number; y: number; scale: number; search: string }[]
  longtasks: { t: number; ms: number }[]
}

/** Installed before the editor loads, in the editor's page only (a probe in every frame document would change
 *  what is measured). Two empty markers placed inside the world, at (0, 0) and (1000, 1000), say where the world
 *  is on screen whatever the camera is made of (a transform, CSS zoom, both); they are read at the start of every
 *  animation frame, when the layout is the one last painted. */
function installProbe(): void {
  if (window !== window.top) return
  const origin = performance.timeOrigin
  const probe = {
    raf: [] as number[],
    camera: [] as Probe['camera'],
    longtasks: [] as Probe['longtasks'],
    updated: new Map<MessageEventSource, number>(),
    paused: false,
  }
  Object.assign(window, { __bench: probe })
  let markers: HTMLElement[] = []
  const mark = (world: Element) =>
    [0, 1000].map((at) => {
      const el = document.createElement('i')
      el.setAttribute('data-bench-marker', '')
      el.style.cssText = `position:absolute;left:${at}px;top:${at}px;width:0;height:0;pointer-events:none`
      world.appendChild(el)
      return el
    })
  const tick = (t: number) => {
    probe.raf.push(origin + t)
    if (!markers[0]?.isConnected) {
      const world = document.querySelector('.world')
      markers = world ? mark(world) : []
    }
    if (markers.length) {
      const [a, b] = markers.map((m) => m.getBoundingClientRect())
      const scale = (b!.left - a!.left) / 1000
      const last = probe.camera.at(-1)
      if (!last || last.x !== a!.left || last.y !== a!.top || last.scale !== scale || last.search !== location.search)
        probe.camera.push({ t: origin + t, x: a!.left, y: a!.top, scale, search: location.search })
    }
    if (!probe.paused) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  /* idle is measured without the sampler, which would wake the page every frame */
  Object.assign(probe, {
    pause: () => (probe.paused = true),
    resume: () => {
      probe.paused = false
      requestAnimationFrame(tick)
    },
  })
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) probe.longtasks.push({ t: origin + e.startTime, ms: e.duration })
  }).observe({ type: 'longtask', buffered: true })
  window.addEventListener('message', (e) => {
    if ((e.data as { type?: string })?.type === 'doop:frame-updated' && e.source && !probe.updated.has(e.source))
      probe.updated.set(e.source, origin + performance.now())
  })
}

export async function openPage(
  browser: Browser,
  base: string,
  cookies: Map<string, string>,
): Promise<{ page: Page; cdp: CDPSession }> {
  /* a context of its own: no cache, storage or cookies carried from the run before */
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  page.setDefaultTimeout(120_000)
  await context.setCookie(
    ...[...cookies].map(([name, value]) => ({ name, value, domain: new URL(base).hostname, path: '/' })),
  )
  await page.evaluateOnNewDocument(installProbe)
  const cdp = await page.createCDPSession()
  /* a window behind another must not be throttled in the middle of a measurement */
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await page.bringToFront()
  return { page, cdp }
}

export function epochNow(): number {
  return performance.timeOrigin + performance.now()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** `events` wheel events at 60 Hz, as a trackpad sends them, each a real input event through the browser. The
 *  sends do not wait for one another: a busy page queues them, as it would a person's. Resolves, once the page has
 *  taken them all, to when the last one was sent (epoch ms): the hand stopped then, however long the queue was. */
export async function wheel(
  cdp: CDPSession,
  at: { x: number; y: number },
  events: number,
  step: { dx?: number; dy?: number; ctrl?: boolean },
): Promise<number> {
  const sent: Promise<unknown>[] = []
  const start = performance.now()
  let lastSent = epochNow()
  for (let i = 0; i < events; i++) {
    const wait = start + i * STEP_MS - performance.now()
    if (wait > 1) await sleep(wait)
    lastSent = epochNow()
    sent.push(
      cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: at.x,
        y: at.y,
        deltaX: step.dx ?? 0,
        deltaY: step.dy ?? 0,
        modifiers: step.ctrl ? 2 : 0,
        pointerType: 'mouse',
      }),
    )
  }
  await Promise.all(sent)
  return lastSent
}

/** Zoom by `factor` about `at` in `events` steps of ctrl+wheel: the editor zooms by exp(-deltaY / 100) and
 *  takes at most 40 a step. */
export function zoom(cdp: CDPSession, at: { x: number; y: number }, factor: number, events: number): Promise<number> {
  const dy = Math.max(-40, Math.min(40, (-100 * Math.log(factor)) / events))
  return wheel(cdp, at, events, { dy, ctrl: true })
}

/** Press, move in `moves` steps at 60 Hz, release; resolves to when the release was sent (epoch ms). */
export async function drag(
  cdp: CDPSession,
  from: { x: number; y: number },
  to: { x: number; y: number },
  moves: number,
): Promise<number> {
  const send = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number) =>
    cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      pointerType: 'mouse',
    })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, pointerType: 'mouse' })
  await send('mousePressed', from.x, from.y)
  const start = performance.now()
  const sent: Promise<unknown>[] = []
  for (let i = 1; i <= moves; i++) {
    const wait = start + i * STEP_MS - performance.now()
    if (wait > 1) await sleep(wait)
    sent.push(send('mouseMoved', from.x + ((to.x - from.x) * i) / moves, from.y + ((to.y - from.y) * i) / moves))
  }
  await Promise.all(sent)
  const released = epochNow()
  await send('mouseReleased', to.x, to.y)
  return released
}

/** Two clicks at `at`, the second counted as a double-click. */
export async function doubleClick(cdp: CDPSession, at: { x: number; y: number }): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, pointerType: 'mouse' })
  for (const clickCount of [1, 2])
    for (const type of ['mousePressed', 'mouseReleased'] as const)
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x: at.x,
        y: at.y,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount,
        pointerType: 'mouse',
      })
}

const KEYS = {
  fit: { key: '!', code: 'Digit1', windowsVirtualKeyCode: 49, modifiers: 8 },
  nextPage: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, modifiers: 0 },
  previousPage: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33, modifiers: 0 },
}

/** Press and release `key`; resolves to when the key went down (epoch ms). */
export async function press(page: Page, cdp: CDPSession, key: keyof typeof KEYS): Promise<number> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  const pressed = epochNow()
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...KEYS[key] })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] })
  return pressed
}
