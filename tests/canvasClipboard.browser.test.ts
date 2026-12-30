import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import type { CanvasRole } from '../shared/canvasRole'
import type { Frame } from '../shared/types'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest, waitForFrameZoom } from './browser'
import { pageOpened } from './canvasPageFixture'

declare global {
  interface Window {
    canvasClipboardHarness: {
      seed: (frames: Frame[], role?: CanvasRole) => void
      pick: (...selectors: string[]) => void
      frames: () => Frame[]
      selectedIds: () => string[]
      picked: () => string[]
      lockFrame: () => void
      notice: () => string | undefined
      undo: () => Promise<void>
    }
  }
}

const HTML = `<!doctype html><html><body style="margin:0;padding:20px">
  <section id="card" style="width:200px;height:100px"><h1>Card</h1><button>Action</button></section>
  <p id="other">Other element</p>
  <div id="empty" style="width:0;height:0"></div>
  <div id="arrow" style="scale:-1 1;width:40px;height:20px">→</div>
  <table><tbody><tr id="row"><td id="cell">Price</td></tr></tbody></table>
</body></html>`
const FRAME: Frame = {
  id: 'f',
  canvasId: 'c',
  name: 'Frame',
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html: HTML,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}

/* These tests go through the real system clipboard. On macOS headless Chromium
   shares the OS pasteboard with everything else on the machine and its reads
   race its writes, so the file is skipped there unless asked for. */
const CLIPBOARD_IS_RELIABLE = process.platform !== 'darwin' || !!process.env.DOOP_CLIPBOARD_TESTS

describe.skipIf(!findBrowserPath() || !CLIPBOARD_IS_RELIABLE)('canvas clipboard shortcuts', { timeout: 20_000 }, () => {
  const pages = pagePerTest({ permissions: ['clipboard-read', 'clipboard-sanitized-write'] })
  let page: Page
  let created: Partial<Frame>[] = []
  let uploads = 0
  let deleted: string[] = []
  const errors: string[] = []

  /* Headless Chromium on macOS binds copy and paste in the OS menu, not in
     Blink, so a key chord alone never fires the clipboard events there; the
     editing command goes along with the key (a macOS-only CDP option). */
  async function chord(key: 'c' | 'x' | 'v') {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    const commands = process.platform === 'darwin' ? [{ c: 'copy', x: 'cut', v: 'paste' }[key]] : undefined
    await page.keyboard.down(mod)
    await page.keyboard.press(key, { commands })
    await page.keyboard.up(mod)
  }

  async function count(selector: string) {
    return page.evaluate((selector) => {
      const html = window.canvasClipboardHarness.frames()[0]!.html
      return new DOMParser().parseFromString(html, 'text/html').querySelectorAll(selector).length
    }, selector)
  }

  async function copyImage() {
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 2
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => {
          if (blob) resolve(blob)
          else reject(new Error('Could not create clipboard image'))
        }),
      )
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    })
  }

  async function seedShapes(frames: Frame[]) {
    await page.evaluate((frames) => window.canvasClipboardHarness.seed(frames), frames)
    await waitForFrameZoom(page, frames.length)
  }

  /* the frame's name at its left end, clear of a picked element's rotate zones */
  async function clickFrameTitle(button: 'left' | 'right' = 'left') {
    await waitForFrameZoom(page, await page.evaluate(() => window.canvasClipboardHarness.frames().length))
    await page.click('[data-frame-title]', { button, offset: { x: 4, y: 9 } })
  }

  async function choose(label: string) {
    const handle = await page.waitForFunction(
      (label) =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (el) => el.firstChild?.textContent === label,
        ),
      {},
      label,
    )
    const item = await handle.asElement()?.toElement('div')
    if (!item) throw new Error(`Missing menu item: ${label}`)
    await item.click()
    await page.waitForSelector('[role="menu"]', { hidden: true })
  }

  /* a double-click on text opens it for editing */
  async function editText() {
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    const inner = await doc.$eval('h1', (el) => el.getBoundingClientRect().toJSON())
    const outer = await page.$eval('iframe[data-doop-frame]', (el) => el.getBoundingClientRect().toJSON())
    const zoom = outer.width / FRAME.width
    await page.mouse.click(outer.x + (inner.x + 5) * zoom, outer.y + (inner.y + 5) * zoom, { count: 2 })
    await doc.waitForSelector('[contenteditable]')
    return doc
  }

  beforeEach(async () => {
    created = []
    uploads = 0
    deleted = []
    page = await pages.open()
    page.setDefaultTimeout(4_000)
    await page.setViewport({ width: 1200, height: 900 })
    page.on('pageerror', (err) => errors.push(String(err)))
    // CanvasPage installs the real shortcuts; its live server connection is outside this test.
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'WebSocket', {
        value: class {
          readyState = 0
          static OPEN = 1
          close() {}
        },
      })
    })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/frames/') && request.method() === 'DELETE')
        deleted.push(path.slice('/api/frames/'.length))
      if (path === '/api/canvases/c/frames' && request.method() === 'POST') {
        const frame: Partial<Frame> = JSON.parse(request.postData()!)
        created.push(frame)
        await request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...FRAME, ...frame, id: `new${created.length}` }),
        })
      } else if (path === '/api/canvases/c/assets') {
        uploads++
        await request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ url: '/clipboard-image.png' }),
        })
      } else if (path === '/api/canvases/c/fonts') {
        await request.respond({ status: 200, contentType: 'application/json', body: '[]' })
      } else if (path === '/api/auth/get-session') {
        /* signed out, as the server says it: a `{}` session has no `user` */
        await request.respond({ status: 200, contentType: 'application/json', body: 'null' })
      } else if (path.startsWith('/api/')) {
        await request.respond({ status: 200, contentType: 'application/json', body: '{}' })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('canvasClipboard.html'))
    await page.waitForFunction(() => !!window.canvasClipboardHarness && !!document.querySelector('.stage'))
    await page.evaluate((frame) => {
      localStorage.clear()
      window.canvasClipboardHarness.seed([frame])
    }, FRAME)
    await page.waitForSelector('iframe[data-doop-frame]')
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    await doc.waitForSelector('#card')
    await pageOpened(page)
    await page.evaluate(() => navigator.clipboard.writeText('external text'))
  })

  afterAll(() => {
    expect(errors).toEqual([])
  })

  it('copies a whole element after a screenshot and pastes its children as one undo step', async () => {
    await copyImage()
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await chord('v')
    await expect.poll(() => count('section')).toBe(2)
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    await doc.waitForSelector('#card-copy')
    expect(await count('#card-copy h1, #card-copy button')).toBe(2)
    expect(uploads).toBe(0)
    await page.evaluate(() => window.canvasClipboardHarness.undo())
    expect(await count('section')).toBe(1)
  })

  it('pastes a copied card on empty canvas, then pastes the same copy back into its frame', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await page.mouse.click(75, 825)
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({ width: 200, height: 100 })
    expect(created[0]!.html).toContain('data-doop-canvas-element="true"')
    expect(created[0]!.html).toContain('<button>Action</button>')
    expect(await count('section')).toBe(1)
    await page.evaluate(() => window.canvasClipboardHarness.pick('#other'))
    await chord('v')
    await expect.poll(() => count('section')).toBe(2)
    expect(created).toHaveLength(1)
  })

  it.each(['keyboard', 'frame menu'])(
    'pastes a standalone rectangle into a frame via the %s, then onto empty canvas',
    async (via) => {
      const shape = {
        ...FRAME,
        id: 'rect',
        name: 'Rectangle',
        x: 470,
        width: 110,
        height: 70,
        html: '<body data-doop-canvas-element="true"><div data-doop-drawing="rectangle" style="position:absolute;left:0;top:0;width:100%;height:100%;background:red"></div></body>',
      }
      const target =
        via === 'keyboard'
          ? FRAME
          : {
              ...FRAME,
              html: HTML.replace(
                'margin:0',
                'position:relative;margin:20px;height:300px;transform:scale(0.5);transform-origin:0 0',
              ),
            }
      await seedShapes([target, shape])
      const doc = (await (await page.$('iframe[title="Frame"]'))!.contentFrame())!
      if (via === 'frame menu') await doc.waitForFunction(() => document.body.style.margin === '20px')
      const rectangle = await page.waitForSelector('iframe[title="Rectangle"]')
      await (await rectangle!.contentFrame())!.waitForSelector('[data-doop-drawing]')
      const box = (await rectangle!.boundingBox())!
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      // The click picks the shape after the double-click window. Let it finish before changing targets.
      await page.waitForFunction(() => window.canvasClipboardHarness.picked().length === 1)
      await chord('c')
      if (via === 'keyboard') {
        await clickFrameTitle()
        await chord('v')
      } else {
        await clickFrameTitle('right')
        await choose('Paste')
      }
      const selector = '[data-doop-drawing="rectangle"]'
      await expect.poll(() => count(selector)).toBe(1)
      expect(created).toHaveLength(0)
      expect(await page.evaluate(() => window.canvasClipboardHarness.frames()[1]!.html)).toBe(shape.html)
      expect(await page.evaluate(() => window.canvasClipboardHarness.picked())).toHaveLength(1)
      const pasted = await doc.waitForSelector(selector)
      expect(await pasted!.evaluate((el) => el.getBoundingClientRect().toJSON())).toMatchObject({
        x: 145,
        y: 115,
        width: 110,
        height: 70,
      })
      await page.evaluate(() => window.canvasClipboardHarness.undo())
      expect(await count(selector)).toBe(0)
      await page.mouse.click(75, 825)
      await chord('v')
      await expect.poll(() => created.length).toBe(1)
      expect(created[0]).toMatchObject({ html: shape.html, width: 110, height: 70 })
    },
  )

  it('pastes an area selection of standalone shapes as separate layers in one undo step', async () => {
    const shape = {
      ...FRAME,
      id: 'a',
      name: 'First',
      x: 450,
      y: 30,
      width: 80,
      height: 60,
      html: '<body data-doop-canvas-element="true"><div data-doop-drawing="rectangle"></div></body>',
    }
    const other = { ...shape, id: 'b', name: 'Second', x: 470, y: 110, width: 40, height: 40 }
    await seedShapes([FRAME, shape, other])
    const first = (await (await page.waitForSelector('iframe[title="First"]'))!.boundingBox())!
    const second = (await (await page.waitForSelector('iframe[title="Second"]'))!.boundingBox())!
    await page.mouse.move(first.x - 12, first.y - 12)
    await page.mouse.down()
    await page.mouse.move(first.x + first.width + 12, second.y + second.height + 12, { steps: 8 })
    await page.mouse.up()
    expect(await page.evaluate(() => window.canvasClipboardHarness.selectedIds())).toEqual([shape.id, other.id])
    await chord('c')
    await clickFrameTitle()
    expect(await page.evaluate(() => window.canvasClipboardHarness.selectedIds())).toEqual([FRAME.id])
    await chord('v')
    const selector = '[data-doop-drawing]'
    await expect.poll(() => count(selector)).toBe(2)
    expect(created).toHaveLength(0)
    expect(await page.evaluate(() => window.canvasClipboardHarness.picked())).toHaveLength(2)
    const doc = (await (await page.$('iframe[title="Frame"]'))!.contentFrame())!
    await doc.waitForSelector(selector)
    expect(await doc.$$eval(selector, (els) => els.map((el) => el.getBoundingClientRect().toJSON()))).toMatchObject([
      { x: 160, y: 90, width: 80, height: 60 },
      { x: 180, y: 170, width: 40, height: 40 },
    ])
    await page.evaluate(() => window.canvasClipboardHarness.undo())
    expect(await count(selector)).toBe(0)
    await page.mouse.click(75, 825)
    await chord('v')
    await expect.poll(() => created.length).toBe(2)
  })

  it('pastes cut layers at the right-click, keeping their spacing and undoing them together', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#other', '#empty', '#card'))
    await chord('x')
    await expect.poll(() => count('section, p')).toBe(0)
    const origin = await page.$eval('iframe[data-doop-frame]', (el) => el.getBoundingClientRect().toJSON())
    const zoom = origin.width / FRAME.width
    await page.mouse.click(75, 825, { button: 'right' })
    await choose('Paste')
    await expect.poll(() => created.length).toBe(3)
    expect(created[0]).toMatchObject({
      x: Math.round((75 - origin.x) / zoom),
      y: Math.round((825 - origin.y) / zoom),
      width: 200,
      height: 100,
    })
    expect(created[1]).toMatchObject({ x: created[0]!.x, y: created[0]!.y! + 116 })
    expect(created[2]).toMatchObject({ y: created[0]!.y, width: 120, height: 120 })
    expect(created[2]!.x).toBeGreaterThan(created[1]!.x! + created[1]!.width!)
    await page.evaluate(() => window.canvasClipboardHarness.undo())
    await expect.poll(() => deleted.sort()).toEqual(['new1', 'new2', 'new3'])
    expect(await count('section, p')).toBe(0)
  })

  it.each(['#arrow', '#row', '#cell'])('keeps %s intact when pasted on the canvas', async (selector) => {
    await page.evaluate((s) => window.canvasClipboardHarness.pick(s), selector)
    await chord('c')
    await page.mouse.click(75, 825)
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    const result = await page.evaluate(
      ({ html, selector }) => {
        const doc = new DOMParser().parseFromString(html, 'text/html')
        const el = doc.querySelector<HTMLElement>(selector)!
        return { scale: el.style.scale, cell: doc.querySelector('table td')?.textContent }
      },
      { html: created[0]!.html!, selector },
    )
    if (selector === '#arrow') expect(result.scale).toBe('-1 1')
    else expect(result.cell).toBe('Price')
  })

  it('pastes a newer external image instead of stale copied elements', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await copyImage()
    await chord('v')
    await expect.poll(() => uploads).toBe(1)
    /* the picture lands as a frame of its own once it has uploaded. The test
       waits for that request: left in flight, it arrived during the next
       test, after `created` was emptied, and was counted as that test's */
    await expect.poll(() => created.length).toBe(1)
    expect(await count('section')).toBe(1)
  })

  it('does not paste an old element when external text replaced the clipboard', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await page.evaluate(() => navigator.clipboard.writeText('new external text'))
    /* the write's promise settles before headless Chromium has committed it to the
       clipboard the paste reads, so a paste right away could still see the token */
    await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text === 'new external text'))
    await chord('v')
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    expect(await count('section')).toBe(1)
    expect(created).toHaveLength(0)
  })

  it('copies and pastes immediately after leaving text editing with Escape', async () => {
    const doc = await editText()
    await page.keyboard.press('Escape')
    await doc.waitForSelector('[contenteditable]', { hidden: true })
    /* Escape hands the keyboard back to the page; the copy event must fire
       on this window, not inside the frame's document */
    await page.waitForFunction(() => document.activeElement?.tagName !== 'IFRAME')
    await chord('c')
    await chord('v')
    await expect.poll(() => count('h1')).toBe(2)
    await doc.waitForFunction(() => document.querySelectorAll('h1').length === 2)
    expect(await count('section')).toBe(1)
  })

  it('keeps focus in another field when a remote lock ends text editing', async () => {
    const doc = await editText()
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'other-field'
      document.body.append(input)
      input.focus()
      window.canvasClipboardHarness.lockFrame()
    })
    await doc.waitForSelector('[contenteditable]', { hidden: true })
    await page.waitForFunction(() => document.activeElement?.tagName !== 'IFRAME')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('other-field')
  })

  it('keeps multiple copied elements together and selects the pasted set', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card', '#other'))
    await chord('c')
    await chord('v')
    await expect.poll(() => count('section, p')).toBe(4)
    expect(await page.evaluate(() => window.canvasClipboardHarness.picked())).toHaveLength(2)
  })

  it('copies through the element menu and pastes with the keyboard', async () => {
    await copyImage()
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    await doc.click('h1', { button: 'right' })
    await choose('Copy')
    // The menu writes asynchronously. Wait for the system clipboard to replace the screenshot.
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('doop:clipboard:')
    await chord('v')
    await expect.poll(() => count('h1')).toBe(2)
    expect(uploads).toBe(0)
  })

  it('cuts the picked element and pastes it back as one undo step each', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('x')
    await expect.poll(() => count('section')).toBe(0)
    expect(await count('#other')).toBe(1)
    await page.evaluate(() => window.canvasClipboardHarness.pick('#other'))
    await chord('v')
    await expect.poll(() => count('section')).toBe(1)
    expect(await count('section h1, section button')).toBe(2)
    await page.evaluate(() => window.canvasClipboardHarness.undo())
    expect(await count('section')).toBe(0)
    await page.evaluate(() => window.canvasClipboardHarness.undo())
    expect(await count('section')).toBe(1)
  })

  it('pastes an immediate cut back into the same frame after loading its styles', async () => {
    await page.evaluate((frame) => {
      let resolveStyles!: (value: Response) => void
      const css = new Promise<Response>((resolve) => {
        resolveStyles = resolve
      })
      const fetch = window.fetch.bind(window)
      window.fetch = (input, init) => (String(input).endsWith('/a/quick-cut.css') ? css : fetch(input, init))
      const html = frame.html
        .replace('<html>', '<html><head><link rel="stylesheet" href="/a/quick-cut.css"></head>')
        .replace('<section id="card"', '<section data-capture-style="a" id="card"')
      window.canvasClipboardHarness.seed([{ ...frame, html }])
      window.canvasClipboardHarness.pick('#card')
      const clipboardData = new DataTransfer()
      window.dispatchEvent(new ClipboardEvent('cut', { clipboardData, cancelable: true }))
      window.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
      resolveStyles(new Response('[data-capture-style="a"]{color:tomato}', { headers: { 'content-type': 'text/css' } }))
    }, FRAME)
    await expect.poll(() => count('section[data-doop-carried-scope]')).toBe(1)
    expect(await count('#other')).toBe(1)
    expect(await count('section')).toBe(1)
  })

  it.each(['c', 'x'] as const)(
    'takes both Shift-clicked canvas shapes with Ctrl+%s after the click delay',
    async (key) => {
      const shapes = ['blue', 'orange'].map((name, i) => ({
        ...FRAME,
        id: name,
        name,
        x: i * 180,
        width: 100,
        height: 100,
        html: `<body data-doop-canvas-element="true" style="margin:0"><div data-doop-drawing="rect" style="width:100px;height:100px;background:${name}"></div></body>`,
      }))
      await seedShapes(shapes)
      const click = async (name: string) => {
        const frame = await page.waitForSelector(`iframe[title="${name}"]`)
        await (await frame!.contentFrame())!.waitForSelector('[data-doop-drawing]')
        const box = (await frame!.boundingBox())!
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      }
      await click(key === 'c' ? 'blue' : 'orange')
      await page.keyboard.down('Shift')
      await click(key === 'c' ? 'orange' : 'blue')
      await page.keyboard.up('Shift')
      // Let both clicks pass the 250 ms double-click window before copying.
      await new Promise((resolve) => setTimeout(resolve, 450))
      await chord(key)
      await chord('v')
      await expect.poll(() => created.map((f) => f.html!).sort()).toEqual(shapes.map((f) => f.html).sort())
      expect(deleted.sort()).toEqual(key === 'x' ? ['blue', 'orange'] : [])
    },
  )

  it('cuts a selected frame and pastes it as a new frame', async () => {
    await clickFrameTitle()
    await chord('x')
    /* the server's broadcast removes the frame from the store; this harness
       has no room, so the delete request is what shows the cut */
    await expect.poll(() => deleted).toEqual(['f'])
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({ html: HTML, width: 400, height: 300 })
  })

  it('copies a locked element on cut and leaves it in place', async () => {
    await page.evaluate((frame) => {
      window.canvasClipboardHarness.seed([
        { ...frame, html: frame.html.replace('id="card"', 'id="card" data-doop-locked="true"') },
      ])
      window.canvasClipboardHarness.pick('#card')
    }, FRAME)
    await chord('x')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('doop:clipboard:')
    expect(await count('section')).toBe(1)
  })

  it('cuts through the element menu', async () => {
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    await doc.click('h1', { button: 'right' })
    await choose('Cut')
    await expect.poll(() => count('h1')).toBe(0)
    expect(await count('section button')).toBe(1)
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('v')
    await expect.poll(() => count('h1')).toBe(1)
  })

  it('cuts a frame through its menu', async () => {
    await clickFrameTitle('right')
    await choose('Cut')
    /* the server's broadcast removes the frame from the store; this harness
       has no room, so the delete request is what shows the cut */
    await expect.poll(() => deleted).toEqual(['f'])
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({ html: HTML, width: 400, height: 300 })
  })

  it('keeps the element when the menu cut is denied by the clipboard', async () => {
    await page.evaluate(() =>
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')),
      }),
    )
    const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
    await doc.click('h1', { button: 'right' })
    await choose('Cut')
    await page.waitForFunction(() => window.canvasClipboardHarness.notice()?.includes('Couldn’t copy'))
    expect(await count('h1')).toBe(1)
  })

  it('copies a frame through its menu and pastes with the keyboard', async () => {
    await copyImage()
    await clickFrameTitle('right')
    await choose('Copy')
    /* the menu's copy writes the clipboard asynchronously: paste once the
       token has replaced the image, or the paste lands the image instead */
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('doop:clipboard:')
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({ html: HTML, width: 400, height: 300 })
    expect(uploads).toBe(0)
  })

  it('replaces an element copy with an entire frame copied through the keyboard', async () => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await clickFrameTitle()
    await chord('c')
    await chord('v')
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({ html: HTML, width: 400, height: 300 })
    expect(await count('section')).toBe(1)
  })

  it.each(['element', 'frame'])('preserves the previous copy when the %s menu copy is denied', async (kind) => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    await page.evaluate(() =>
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')),
      }),
    )
    if (kind === 'frame') await clickFrameTitle('right')
    else {
      const doc = (await (await page.$('iframe[data-doop-frame]'))!.contentFrame())!
      await doc.click('#other', { button: 'right' })
    }
    await choose('Copy')
    await page.waitForFunction(() => window.canvasClipboardHarness.notice()?.includes('Couldn’t copy'))
    await chord('v')
    await expect.poll(() => count('section')).toBe(2)
    expect(await count('#card-copy h1, #card-copy button')).toBe(2)
    expect(created).toHaveLength(0)
  })

  it('leaves native text copy and paste alone while an element is selected', async () => {
    await page.evaluate(() => {
      window.canvasClipboardHarness.pick('#card')
      const input = document.createElement('input')
      input.id = 'native-input'
      input.value = 'native text'
      document.body.append(input)
      input.focus()
      input.select()
    })
    await chord('c')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('native text')
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('#native-input')!
      input.value = ''
    })
    await chord('v')
    expect(await page.$eval('#native-input', (input) => (input as HTMLInputElement).value)).toBe('native text')
    expect(await count('section')).toBe(1)
  })

  it('copies selected paragraph text instead of the selected canvas element', async () => {
    await page.evaluate(() => {
      window.canvasClipboardHarness.pick('#card')
      const paragraph = document.createElement('p')
      paragraph.textContent = 'selected paragraph text'
      document.body.append(paragraph)
      const range = document.createRange()
      range.selectNodeContents(paragraph)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    await chord('c')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('selected paragraph text')
    expect(await count('section')).toBe(1)
  })

  it('duplicates the picked element when the key arrives as uppercase D', async () => {
    await page.evaluate(() => {
      window.canvasClipboardHarness.pick('#card')
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'D',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
    expect(await count('section')).toBe(2)
    expect(created).toHaveLength(0)
    expect(await page.evaluate(() => window.canvasClipboardHarness.picked())).toEqual(['#card-copy'])
  })

  it.each(['view', 'frame', 'element'] as const)('respects %s protection when pasting', async (lock) => {
    await page.evaluate(() => window.canvasClipboardHarness.pick('#card'))
    await chord('c')
    expect(await page.evaluate(() => navigator.clipboard.readText())).not.toBe('external text')
    await page.evaluate(
      ({ frame, lock }) => {
        window.canvasClipboardHarness.seed(
          [
            {
              ...frame,
              locked: lock === 'frame',
              html:
                lock === 'element' ? frame.html.replace('id="card"', 'id="card" data-doop-locked="true"') : frame.html,
            },
          ],
          lock === 'view' ? 'view' : 'edit',
        )
        window.canvasClipboardHarness.pick('#card')
      },
      { frame: FRAME, lock },
    )
    await chord('v')
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    expect(await count('section')).toBe(1)
    expect(created).toHaveLength(0)
    expect(uploads).toBe(0)
  })
})
