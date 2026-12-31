import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import type { Canvas } from '../shared/types'
import { scanInteractions } from '../shared/prototype'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, serveBuilt, type BuiltServer, screenshotPath, waitForFrameZoom } from './browser'
import { freePort, startServer, type Server } from './harness'
import { pageOpened } from './canvasPageFixture'

declare const window: typeof globalThis.window & { prevented: boolean[] }

describe.skipIf(!findBrowserPath())('page list controls and keyboard history', () => {
  let web: BuiltServer
  let server: Server
  const pages = pagePerTest()
  let page: Page
  let origin: string
  /* every test signs up as someone new, so each works on a canvas of its own */
  let accounts = 0
  beforeAll(async () => {
    /* the web server needs the backend's port for its proxy and the backend needs its
       origin as BETTER_AUTH_URL, so the port is picked before either starts */
    const port = await freePort()
    web = await serveBuilt({
      '/api': { target: `http://localhost:${port}` },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
    })
    origin = web.origin
    server = await startServer({ PORT: String(port), BETTER_AUTH_URL: origin })
  }, 60_000)
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await page.goto(origin)
    const canvasId = await page.evaluate(async (email) => {
      const signup = await fetch('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Pages Tester', email, password: 'password12345' }),
      })
      if (!signup.ok) throw new Error(await signup.text())
      /* a fresh account is asked the onboarding questions over its first page,
         and that modal's overlay would take the clicks meant for the canvas */
      await fetch('/api/me/onboarding', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: null, intent: null }),
      })
      const canvas: { id: string } = await (
        await fetch('/api/canvases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Page interactions' }),
        })
      ).json()
      return canvas.id
    }, `page-controls-${++accounts}@test.dev`)
    await page.goto(`${origin}/c/${canvasId}`)
    /* the Layers heading paints before the canvas's pages arrive; the first
       assertion counts page rows, so wait for the list itself */
    await page.waitForSelector('[data-slot="frame-section-heading"]')
    await page.waitForSelector('[data-page-id]')
  }, 60_000)
  afterAll(async () => {
    await web?.close()
    await server?.stop()
  })

  async function shortcut(redo = false) {
    // The WebSocket can paint the result before the HTTP response releases
    // history's busy guard. Wait for this shortcut's own request to finish
    // before sending the next one, including when an earlier save is in flight.
    const completed = page
      .waitForRequest(
        (request) =>
          ['PUT', 'PATCH', 'POST', 'DELETE'].includes(request.method()) &&
          /^\/api\/(canvases|frames)\//.test(new URL(request.url()).pathname),
      )
      .then(async (request) => {
        const response =
          request.response() ?? (await page.waitForResponse((response) => response.request() === request))
        await response.text()
        expect(response.ok()).toBe(true)
      })
    await page.keyboard.down('Meta')
    if (redo) await page.keyboard.down('Shift')
    await page.keyboard.press('z')
    if (redo) await page.keyboard.up('Shift')
    await page.keyboard.up('Meta')
    await completed
    await page.evaluate(() => new Promise(requestAnimationFrame))
  }

  it('reopens a bare canvas on the last page at its pan and zoom, even when closed immediately', async () => {
    const url = page.url()
    const camera = () => page.$eval('.world', (el) => (el as HTMLElement).style.transform)
    const moved = (before: string) =>
      page.waitForFunction((old) => document.querySelector<HTMLElement>('.world')!.style.transform !== old, {}, before)
    const firstId = await page.$eval('[data-page-id]', (el) => el.getAttribute('data-page-id')!)
    const firstFit = await camera()
    await page.mouse.move(700, 400)
    await page.mouse.wheel({ deltaX: 75 })
    await moved(firstFit)
    const firstView = await camera()
    await page.click('button[aria-label="Add page"]')
    await page.waitForSelector('[data-page-id]:nth-child(2) button[aria-current="page"]')
    const pageId = new URL(page.url()).searchParams.get('page')
    expect(pageId).toBeTruthy()
    const start = await camera()
    await page.mouse.move(700, 400)
    await page.keyboard.down('Control')
    await page.mouse.wheel({ deltaY: 30 })
    await page.keyboard.up('Control')
    await moved(start)
    const zoomed = await camera()
    await page.mouse.wheel({ deltaY: 100, deltaX: 60 })
    await moved(zoomed)
    const saved = await camera()

    /* An in-app navigation unmounts the stage without a pagehide. */
    await page.evaluate(() => {
      history.pushState(null, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await page.waitForSelector('.stage', { hidden: true })
    await page.goto(url)
    await page.waitForSelector('[data-page-id] button[aria-current="page"]')
    expect(new URL(page.url()).searchParams.get('page')).toBe(pageId)
    expect(await camera()).toBe(saved)

    /* Closing the whole document also saves a move that has not yet settled. */
    await page.mouse.wheel({ deltaY: 90 })
    await moved(saved)
    const latest = await camera()
    await page.goto(url)
    await page.waitForSelector('[data-page-id] button[aria-current="page"]')
    expect(new URL(page.url()).searchParams.get('page')).toBe(pageId)
    expect(await camera()).toBe(latest)

    /* A link to a different page wins, and each page still has its own camera. */
    await page.goto(url + '?page=' + encodeURIComponent(firstId))
    await page.waitForSelector('[data-page-id]:first-child button[aria-current="page"]')
    expect(await camera()).toBe(firstView)
    await page.click('[data-page-id]:last-child button')
    await page.waitForSelector('[data-page-id]:last-child button[aria-current="page"]')
    expect(await camera()).toBe(latest)
  }, 20_000)

  it('copies another page’s link without leaving the current page', async () => {
    await page.browserContext().overridePermissions(origin, ['clipboard-read', 'clipboard-sanitized-write'])
    const canvasPath = new URL(page.url()).pathname
    await page.click('button[aria-label="Add page"]')
    await page.waitForFunction(() => document.querySelectorAll('[data-page-id]').length === 2)
    await page.waitForSelector('button[aria-label="Add page"]:enabled')
    const source = '[data-page-id]:first-child button'
    const target = '[data-page-id]:last-child button'
    await page.click(source)
    const currentUrl = page.url()
    await page.click(target, { button: 'right' })
    expect(await page.$eval(source, (el) => el.getAttribute('aria-current'))).toBe('page')
    expect(page.url()).toBe(currentUrl)
    await page.locator('::-p-aria(Copy link to page)').setTimeout(3000).click()
    await page.waitForSelector('::-p-text(Page link copied)')
    expect(await page.$eval(source, (el) => el.getAttribute('aria-current'))).toBe('page')
    expect(page.url()).toBe(currentUrl)

    const id = await page.$eval(target, (el) => el.closest('[data-page-id]')!.getAttribute('data-page-id'))
    const link = new URL(await page.evaluate(() => navigator.clipboard.readText()))
    expect(link.origin).toBe(origin)
    expect(link.pathname).toBe(canvasPath)
    expect([...link.searchParams]).toEqual([['page', id]])
    await page.goto(link.href)
    await page.waitForSelector('[data-page-id]:last-child [aria-current="page"]')
  }, 20_000)

  it('drags pages, double-clicks to rename, and restores a deleted page and frame with Cmd+Z', async () => {
    // Exercise the ordering that made this test race on CI: broadcasts land first.
    await page.emulateNetworkConditions({ offline: false, download: -1, upload: -1, latency: 150 })
    const framePlus = await page.$eval('button[aria-label="New frame"] svg', (el) => el.outerHTML)
    const typography = (element: Element) => {
      const style = getComputedStyle(element)
      return [style.fontFamily, style.fontSize, style.fontWeight, style.letterSpacing, style.textTransform]
    }
    const frameTypography = await page.$eval('[data-slot="frame-section-heading"]', typography)
    /* pages sit above the frames, Figma-style, with Find in the Pages heading */
    expect(await page.$$('[data-page-id]')).toHaveLength(1)
    await page.waitForSelector('button[aria-label="Add page"]')
    expect(await page.$('[data-slot="pages-panel"] button[aria-label="Find"]')).not.toBeNull()
    expect(await page.$('[data-slot="frame-section-heading"]')).not.toBeNull()
    expect(await page.$eval('button[aria-label="Add page"] svg', (el) => el.outerHTML)).toBe(framePlus)
    expect(await page.$eval('[data-slot="page-section-heading"]', typography)).toEqual(frameTypography)
    await page.click('button[aria-label="Add page"]')
    await page.waitForFunction(() => document.querySelectorAll('[data-page-id]').length === 2)
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>('button[aria-label="Add page"]')!.disabled,
    )
    expect(await page.$$('[aria-label^="Rename "]')).toHaveLength(0)
    expect(await page.$$('[aria-label^="Move Page"]')).toHaveLength(0)
    expect(await page.$$('button[aria-label^="Delete "]')).toHaveLength(0)
    const rows = await page.$$('[data-page-id]')
    const first = await rows[0]!.boundingBox()
    const second = await rows[1]!.boundingBox()
    await page.mouse.move(second!.x + 50, second!.y + second!.height / 2)
    await page.mouse.down()
    await page.mouse.move(first!.x + 50, first!.y + 2, { steps: 8 })
    await page.mouse.up()
    await page.waitForFunction(() => document.querySelector('[data-page-id]')?.textContent?.includes('Page 2'))
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>('button[aria-label="Add page"]')!.disabled,
    )
    await page.click('[data-page-id] > button:first-of-type', { count: 2 })
    await page.waitForSelector('input[aria-label="Page name"]')
    /* the row being renamed is the active one (a grey fill); the input reads
       as ink on its own white surface, not as text on the row's fill */
    expect(
      await page.$eval('input[aria-label="Page name"]', (input) => [
        getComputedStyle(input).color === getComputedStyle(document.body).color,
        getComputedStyle(input).backgroundColor !== getComputedStyle(input.closest('[data-page-id]')!).backgroundColor,
      ]),
    ).toEqual([true, true])
    await page.type('input[aria-label="Page name"]', 'Ideas')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('[data-page-id]')?.textContent?.includes('Ideas'))
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>('button[aria-label="Add page"]')!.disabled,
    )
    const selectedColor = await page.$eval(
      '[data-page-id] button[aria-current="page"]',
      (button) => getComputedStyle(button.parentElement!).backgroundColor,
    )
    await page.click('button[aria-label="New frame"]')
    await page.waitForSelector('iframe[data-doop-frame]')
    await page.waitForSelector('[role="treeitem"][aria-selected="true"]')
    expect(selectedColor).toBe(
      await page.$eval('[role="treeitem"][aria-selected="true"]', (row) => getComputedStyle(row).backgroundColor),
    )
    await page.keyboard.press('Delete')
    await page.waitForFunction(() => document.querySelectorAll('iframe[data-doop-frame]').length === 0)
    await page.screenshot({ path: screenshotPath('doop-pages-controls.png') })
    await page.click('[data-page-id] button[aria-current="page"]', { button: 'right' })
    await page.waitForSelector('[role="menuitem"]')
    await page.click('[role="menuitem"]:last-child')
    await page.waitForFunction(() => document.querySelectorAll('[data-page-id]').length === 1)
    await shortcut()
    await page.waitForFunction(() => document.querySelector('[data-page-id]')?.textContent?.includes('Ideas'))
    expect(await page.$eval('[data-page-id]', (row) => row.textContent)).toContain('Ideas')
    expect(await page.$('iframe[data-doop-frame]')).toBeNull()
    await shortcut()
    await page.waitForSelector('iframe[data-doop-frame]')
    expect(await page.$eval('[aria-current="page"]', (button) => button.textContent)).toBe('Ideas')
    await shortcut(true)
    await page.waitForFunction(() => document.querySelectorAll('iframe[data-doop-frame]').length === 0)
    await shortcut(true)
    await page.waitForFunction(() => document.querySelectorAll('[data-page-id]').length === 1)
    await page.click('[data-page-id] button[aria-current="page"]', { button: 'right' })
    await page.waitForSelector('[role="menuitem"]')
    expect(await page.$eval('[role="menuitem"]:last-child', (item) => item.getAttribute('aria-disabled'))).toBe('true')
    await page.click('[role="menuitem"]:first-child')
    await page.waitForSelector('input[aria-label="Page name"]')
    await page.type('input[aria-label="Page name"]', 'Main')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('[data-page-id]')?.textContent?.includes('Main'))
  }, 20_000)

  async function reloadCheckout() {
    await page.reload()
    await page.waitForSelector('[data-section-title]')
    await waitForFrameZoom(page, 2)
    await pageOpened(page)
  }

  async function wrapCheckout() {
    await page.evaluate(async () => {
      const canvasId = location.pathname.split('/')[2]
      for (const [name, x] of [
        ['Cart', 120],
        ['Checkout', 380],
      ]) {
        const response = await fetch(`/api/canvases/${canvasId}/frames`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, x, y: 180, width: 180, height: 280 }),
        })
        if (!response.ok) throw new Error(await response.text())
      }
    })
    await page.waitForFunction(() => document.querySelectorAll('[data-frame-title]').length === 2)
    await page.keyboard.down('Meta')
    await page.keyboard.press('a')
    await page.keyboard.up('Meta')
    await page.click('[data-frame-title]', { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Wrap in new section)').click()
    await page.waitForSelector('[data-section-title][aria-pressed="true"]')
  }

  it('publishes a handoff independently of the screens, reopens it from Pages and clears it', async () => {
    const wrapped = page.waitForResponse((r) => r.url().endsWith('/sections') && r.ok())
    await wrapCheckout()
    await wrapped
    const status = 'button[aria-label="Section handoff status"]'
    const panel = '[aria-label="Section properties"]'
    async function pick(label: string) {
      await page.locator(status).click()
      await page.locator(`[role="menuitem"]::-p-text(${label})`).click()
    }
    async function save(label: string) {
      const saved = page.waitForResponse((r) => r.url().endsWith('/handoff'))
      await page.locator(`${panel} button[data-slot=button]::-p-text(${label})`).click()
      expect((await saved).ok()).toBe(true)
    }
    await pick('Ready for dev')
    await page.type(`${panel} textarea`, 'Use the redlined spacing')
    await save('Save')
    await page.waitForSelector('[data-section-title] [data-section-handoff=ready_for_dev]')
    await page.reload()
    await page.locator('[aria-label="Section handoffs"]').click()
    await page.locator('[role="menuitem"]::-p-text(Section 1)').click()
    await page.waitForSelector(`${panel} p::-p-text(Use the redlined spacing)`)
    await page.waitForSelector(`${panel} button::-p-text(Frames signed off · 0/2)`)
    await pick('Completed')
    await save('Save')
    await page.waitForSelector('[data-section-link] [data-section-handoff=completed]')
    await pick('Clear status')
    await save('Clear')
    await page.waitForSelector('[data-section-handoff]', { hidden: true })
    expect(await page.$('[aria-label="Section handoffs"]')).toBeNull()
  }, 20_000)

  it('edits the selected section, wraps its contents and preserves screen spacing through alignment and undo', async () => {
    await page.click('button[aria-label="Page settings"]')
    await page.waitForSelector('input[aria-label="Background"]')
    await wrapCheckout()
    const field = (label: string) => `[aria-label="Section properties"] input[aria-label="${label}"]`
    const read = (label: string) => page.$eval(field(label), (el) => (el as HTMLInputElement).value)
    const positions = () =>
      page.$$eval('[data-frame-box]', (boxes) =>
        boxes.map((box) => (box as HTMLElement).offsetLeft).sort((a, b) => a - b),
      )
    const edit = async (label: string, value: string) => {
      await page.locator(field(label)).fill(value)
      await page.keyboard.press('Enter')
    }

    await page.waitForSelector(field('Section name'))
    expect(await page.$('input[aria-label="Background"]')).toBeNull()
    await edit('Section name', 'Purchase')
    await edit('Fill color', '2563eb')
    await edit('Fill opacity', '30')
    await edit('Border color', '328bee')
    await edit('Border width', '3')
    expect(await read('Corner radius')).toBe('8')
    await edit('Corner radius', '0')
    const radius = () => page.$eval('[data-section]', (box) => getComputedStyle(box).borderTopLeftRadius)
    await expect.poll(radius).toBe('0px')
    await edit('Corner radius', '24')
    await shortcut()
    await expect.poll(radius).toBe('0px')
    await shortcut(true)
    await expect.poll(() => read('Corner radius')).toBe('24')
    await edit('Padding', '24')
    expect(await read('Width')).toBe('488')
    expect(await read('Height')).toBe('328')
    await edit('Width', '620')
    expect(await positions()).toEqual([120, 380])
    await page.click('button[aria-label="Align right"]')
    await expect.poll(positions).toEqual([276, 536])
    await shortcut()
    await expect.poll(positions).toEqual([120, 380])
    await page.locator('button::-p-text(Wrap to contents)').click()
    expect(await read('Width')).toBe('488')
    expect(await positions()).toEqual([120, 380])
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/sections') && r.request().postData()?.includes('"x":150') === true && r.ok(),
    )
    await edit('X position', '150')
    await saved
    await reloadCheckout()
    await page.click('[data-section-title]')
    await page.waitForSelector(field('Section name'))
    await expect.poll(positions).toEqual([174, 434])
    expect(await read('Section name')).toBe('Purchase')
    expect(await read('Fill color')).toBe('#2563eb')
    expect(await read('Fill opacity')).toBe('30')
    expect(await read('Border color')).toBe('#328bee')
    expect(await read('Border width')).toBe('3')
    expect(await read('Corner radius')).toBe('24')
    expect(await read('Padding')).toBe('24')
    await page.screenshot({ path: screenshotPath('doop-section-properties.png') })
  }, 25_000)

  it('wraps two screens and persists a section nudge as one undoable move', async () => {
    await wrapCheckout()
    const positions = () =>
      page.$$eval('[data-section], [data-frame-box]', (boxes) =>
        boxes.map((box) => (box as HTMLElement).offsetLeft).sort((a, b) => a - b),
      )
    const before = await positions()
    expect(before).toEqual([expect.any(Number), 120, 380])
    const sectionY = () => page.$eval('[data-section]', (box) => (box as HTMLElement).offsetTop)
    const top = await sectionY()
    await page.focus('[data-slot="pages-split"]')
    await page.keyboard.press('ArrowDown')
    expect(await sectionY()).toBe(top)
    await page.click('[aria-label="Section options"]')
    await page.locator('[role="menuitem"]::-p-text(Resize to fit)').click()
    await page.waitForSelector('[data-section-controls]:focus')
    const moved = before.map((x) => x + 11)
    await page.keyboard.down('ArrowRight')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.down('Shift')
    await page.keyboard.down('ArrowRight')
    await page.keyboard.up('ArrowRight')
    await page.keyboard.up('Shift')
    await expect.poll(positions).toEqual(moved)
    expect(await sectionY()).toBe(top + 1)
    const stageX = () => page.$eval('[data-section]', (box) => box.getBoundingClientRect().left)
    const start = await stageX()
    await page.keyboard.down('Space')
    await page.mouse.move(730, 480)
    await page.mouse.down()
    await page.mouse.move(770, 480, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up('Space')
    await expect.poll(stageX).toBeCloseTo(start + 40, 0)

    await shortcut()
    await expect.poll(positions).toEqual(before)
    expect(await sectionY()).toBe(top)
    await shortcut(true)
    await expect.poll(positions).toEqual(moved)

    await reloadCheckout()
    await expect.poll(positions).toEqual(moved)

    await page.click('[data-section-title]')
    await page.click('[data-frame-title]')
    await page.keyboard.press('Enter')
    expect(await page.$('[data-section-title][aria-pressed="true"]')).toBeNull()
  }, 20_000)

  it('duplicates the selected flow with Cmd+D and pastes the complete selection on a new page', async () => {
    await wrapCheckout()
    const counts = () =>
      page.evaluate(() => [
        document.querySelectorAll('[data-section]').length,
        document.querySelectorAll('[data-frame-box]').length,
      ])
    await page.keyboard.down('Meta')
    await page.keyboard.press('d')
    await page.keyboard.up('Meta')
    await expect.poll(counts).toEqual([2, 4])
    await page.waitForSelector('[data-section-title][aria-pressed=true]::-p-text(Section 1 copy)')
    const token = await page.evaluate(() => {
      const clipboardData = new DataTransfer()
      document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
      return clipboardData.getData('text/plain')
    })
    expect(token).toBeTruthy()
    await shortcut()
    await expect.poll(counts).toEqual([1, 2])
    await page.click('button[aria-label="Add page"]')
    await expect.poll(counts).toEqual([0, 0])
    await page.evaluate((token) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', token)
      document.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
    }, token)
    await page.waitForSelector('[data-section-title][aria-pressed=true]::-p-text(Section 1 copy)')
    await expect.poll(counts).toEqual([1, 2])
    await page.reload()
    await expect.poll(counts).toEqual([1, 2])
  }, 20_000)

  it('keeps a component’s prototype link inside the duplicated section', async () => {
    const { pageId, sourceId } = await page.evaluate(async () => {
      const base = '/api/canvases/' + location.pathname.split('/')[2]
      const pageId = document.querySelector<HTMLElement>('[data-page-id]')!.dataset.pageId!
      async function write(path: string, body: unknown, method = 'POST'): Promise<unknown> {
        const response = await fetch(base + path, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error(await response.text())
        return response.json()
      }
      const html = `<button data-doop-id="jumpgo" data-doop-on="click" data-doop-action="section:${pageId}/cart">Go</button>`
      const start = (await write('/frames', { name: 'Start', x: 100, y: 200, width: 180, height: 240, html })) as {
        id: string
      }
      await write('/components', { name: 'Continue', frameId: start.id, element: 'jumpgo' })
      await write('/frames', { name: 'Cart', x: 400, y: 200, width: 180, height: 240 })
      const sections = [
        { id: 'shop', name: 'Shop', x: 50, y: 100, width: 600, height: 400 },
        { id: 'cart', name: 'Cart', x: 360, y: 160, width: 260, height: 310 },
      ]
      await write(
        '/pages/' + pageId + '/sections',
        { changes: sections.map((after) => ({ before: null, after })) },
        'PUT',
      )
      return { pageId, sourceId: start.id }
    })
    await page.reload()
    await page.locator('[data-section-title=shop]').click()
    await page.keyboard.down('Meta')
    await page.keyboard.press('d')
    await page.keyboard.up('Meta')
    await page.waitForSelector('[data-section-title][aria-pressed=true]::-p-text(Shop copy)')
    const { frames, pages } = await page.evaluate(async () => {
      const data = await fetch('/api/canvases/' + location.pathname.split('/')[2])
      return (await data.json()) as Canvas
    })
    const cart = pages![0]!.sections!.find((s) => s.name === 'Cart' && s.id !== 'cart')!
    const source = frames.find((f) => f.id === sourceId)!
    const copy = frames.find((f) => f.name === 'Start' && f.id !== sourceId)!
    expect(source.html).toContain('data-doop-component')
    expect(copy.html).toContain('data-doop-instance')
    expect(scanInteractions(source.html)[0]!.interactions[0]!.section).toEqual({ pageId, sectionId: 'cart' })
    expect(scanInteractions(copy.html)[0]!.interactions[0]!.section).toEqual({ pageId, sectionId: cart.id })
  }, 20_000)

  it('lands an Alt-dragged section and its screens together without moving the original', async () => {
    await page.setViewport({ width: 2000, height: 960 })
    await wrapCheckout()
    await waitForFrameZoom(page, 2)
    const xPositions = (selector: string) =>
      page.$$eval(selector, (boxes) => boxes.map((box) => (box as HTMLElement).offsetLeft).sort((a, b) => a - b))
    const title = await page.$eval('[data-section-title]', (el) => el.getBoundingClientRect().toJSON() as DOMRect)
    const x = title.left + 15
    const y = title.top + 12
    await page.mouse.move(x, y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(x + 680, y, { steps: 5 })
    await page.waitForSelector('[data-section-copy]')
    expect(await xPositions('[data-frame-box]')).toEqual([120, 380])
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(() => xPositions('[data-section]')).toHaveLength(2)
    const [a, b] = await xPositions('[data-section]')
    const dx = b! - a!
    expect(dx).toBeGreaterThan(0)
    await expect.poll(() => xPositions('[data-frame-box]')).toEqual([120, 380, 120 + dx, 380 + dx])
    await shortcut()
    await expect.poll(() => xPositions('[data-frame-box]')).toEqual([120, 380])
    expect(await xPositions('[data-section]')).toEqual([a])
  }, 20_000)

  it('transfers a nested section and its screen between flows as one undoable drag', async () => {
    await page.setViewport({ width: 1920, height: 960 })
    await page.evaluate(async () => {
      const base = `/api/canvases/${location.pathname.split('/')[2]}`
      const pageId = document.querySelector<HTMLElement>('[data-page-id]')!.dataset.pageId
      async function write(method: string, path: string, body: unknown) {
        const response = await fetch(base + path, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error(await response.text())
      }
      await write('POST', '/frames', { name: 'Card', x: 120, y: 235, width: 120, height: 120 })
      const sections = [
        { id: 'pay', name: 'Pay', x: 80, y: 180, width: 200, height: 240, padding: 130 },
        { id: 'old', name: 'Old flow', x: 0, y: 60, width: 360, height: 430 },
        { id: 'new', name: 'New flow', x: 480, y: 60, width: 360, height: 430 },
      ]
      await write('PUT', `/pages/${pageId}/sections`, { changes: sections.map((after) => ({ before: null, after })) })
    })
    const positions = () =>
      page.$$eval('[data-section], [data-frame-box]', (boxes) =>
        Object.fromEntries(
          boxes.map((box) => [box.getAttribute('data-section') ?? 'screen', (box as HTMLElement).offsetLeft]),
        ),
      )
    async function drag(id: string, dx: number) {
      const point = await page.$eval(`[data-section-title="${id}"]`, (title) => {
        const box = title.getBoundingClientRect()
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      })
      const saved = page.waitForResponse((r) => r.url().endsWith('/sections') && r.request().method() === 'PUT')
      await page.mouse.move(point.x, point.y)
      await page.mouse.down()
      await page.mouse.move(point.x + dx, point.y, { steps: 6 })
      if (id === 'pay') await page.waitForSelector('[data-section="new"][data-section-drop-target]')
      await page.mouse.up()
      expect((await saved).ok()).toBe(true)
    }

    const initial = { old: 0, new: 480, pay: 80, screen: 120 }
    await expect.poll(positions).toEqual(initial)
    await page.click('[data-section-title="pay"]')
    await page.locator('button::-p-text(Wrap to contents)').click()
    await expect.poll(positions).toEqual({ ...initial, old: -90, pay: -10 })
    await page.waitForSelector('button::-p-text(Inside Old flow)')
    await shortcut()
    await expect.poll(positions).toEqual(initial)
    await drag('old', 30)
    const before = { old: 30, new: 480, pay: 110, screen: 150 }
    expect(await positions()).toEqual(before)
    await drag('pay', 450)
    const transferred = { old: 30, new: 480, pay: 560, screen: 600 }
    expect(await positions()).toEqual(transferred)
    await shortcut()
    await expect.poll(positions).toEqual(before)
    await shortcut(true)
    await expect.poll(positions).toEqual(transferred)
    await drag('old', -30)
    expect(await positions()).toEqual({ ...transferred, old: 0 })
    await drag('new', 20)
    await page.reload()
    await expect.poll(positions).toEqual({ old: 0, new: 500, pay: 580, screen: 620 })
  }, 25_000)

  it('moves a selected frame through the page picker and undoes the move', async () => {
    /* the page names are the server's to choose, so the destination's is read
       rather than assumed */
    const pageCount = (await page.$$('[data-page-id]')).length
    await page.click('button[aria-label="Add page"]')
    await page.waitForFunction((n) => document.querySelectorAll('[data-page-id]').length === n + 1, {}, pageCount)
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>('button[aria-label="Add page"]')!.disabled,
    )
    const source = await page.$eval(
      '[aria-current="page"]',
      (button) => button.closest<HTMLElement>('[data-page-id]')!.dataset.pageId!,
    )
    const destination = await page.$eval(
      '[data-page-id] > button:first-of-type:not([aria-current="page"])',
      (button) => button.textContent,
    )
    await page.click('button[aria-label="New frame"]')
    await page.waitForSelector('iframe[data-doop-frame]')
    /* the room's broadcast can paint the frame before the create response
       selects it, and the picker only shows for a selection */
    await page.waitForSelector('[aria-label="Move selection to page"]:not([disabled])')
    await page.click('[aria-label="Move selection to page"]')
    await page.waitForSelector('[role="option"]')
    expect(await page.$$('[role="option"]')).toHaveLength(1)
    expect(await page.$eval('[role="option"]', (option) => option.textContent)).toBe(destination)
    /* keys in the open list stay with it: ⌫ must not delete the frame being
       moved, nor a letter switch the canvas tool */
    await page.keyboard.press('Backspace')
    await page.keyboard.press('r')
    expect(await page.$$('iframe[data-doop-frame]')).toHaveLength(1)
    expect(await page.$eval('button[aria-label="Rectangle"]', (b) => b.getAttribute('aria-pressed'))).toBe('false')
    expect(await page.$('[role="option"]')).not.toBeNull()
    await page.screenshot({ path: screenshotPath('doop-page-move.png') })
    await page.click('[role="option"]')
    await page.waitForFunction(
      (name) => document.querySelector('[aria-current="page"]')?.textContent === name,
      {},
      destination,
    )
    await page.waitForSelector('iframe[data-doop-frame]')
    await shortcut()
    await page.waitForFunction(
      (id) => document.querySelector(`[data-page-id="${id}"] [aria-current="page"]`),
      {},
      source,
    )
    await page.waitForSelector('iframe[data-doop-frame]')
    await shortcut(true)
    await page.waitForFunction(
      (name) => document.querySelector('[aria-current="page"]')?.textContent === name,
      {},
      destination,
    )
    await page.waitForSelector('iframe[data-doop-frame]')
  }, 20_000)

  it('claims Backspace on the canvas: deletes the selection, never leaves the page', async () => {
    await page.keyboard.press('Escape')
    const before = (await page.$$('iframe[data-doop-frame]')).length
    const url = page.url()
    await page.evaluate(() => {
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace') window.prevented.push(e.defaultPrevented)
      })
      window.prevented = []
    })
    /* nothing selected: the key does nothing, and the browser never sees an
       unhandled Backspace (some engines take one as "back") */
    await page.keyboard.press('Backspace')
    expect(await page.$$('iframe[data-doop-frame]')).toHaveLength(before)
    expect(page.url()).toBe(url)
    expect(await page.evaluate(() => window.prevented)).toEqual([true])
    /* a selected frame goes */
    await page.click('button[aria-label="New frame"]')
    // Selection and paged HTML can arrive in either order. Wait for both
    // before testing keyboard deletion of the visible frame.
    await page.waitForSelector('[role="treeitem"][aria-selected="true"]')
    await page.waitForFunction((n) => document.querySelectorAll('iframe[data-doop-frame]').length === n, {}, before + 1)
    const deleted = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' && new URL(response.url()).pathname.startsWith('/api/frames/'),
    )
    await page.keyboard.press('Backspace')
    expect((await deleted).ok()).toBe(true)
    await page.waitForFunction((n) => document.querySelectorAll('iframe[data-doop-frame]').length === n, {}, before)
    expect(page.url()).toBe(url)
    expect(await page.evaluate(() => window.prevented)).toEqual([true, true])
  }, 20_000)
})
