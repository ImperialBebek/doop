import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { editingFrame, frameBarrier, pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

/* A double-click on text opens it for editing with all of it selected, and
   the next keys are typing, as in any design tool: they replace the
   selection rather than reach the canvas's single-key shortcuts (T is the
   Text tool, R the rectangle…). The double-click lands on the canvas's
   shield, outside the frame's sandboxed document, so the keyboard has to be
   handed to the frame for the runtime's own focus to count. */
describe.skipIf(!findBrowserPath())('typing into text opened by a double-click', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  const FRAME = canvasFrame({ id: 'frame', name: 'Card', x: 0, y: 0, width: 600, height: 400 })
  FRAME.html = '<body style="margin:0"><p id="copy" style="font:32px/1.4 Arial;margin:40px">Edit me</p></body>'
  /* a text shape placed straight on the canvas, as the Text tool makes one */
  const SHAPE = canvasFrame({ id: 'shape', name: 'Text', x: 700, y: 100, width: 200, height: 64 })
  SHAPE.html =
    '<!doctype html><html style="width:100%;height:100%;margin:0"><head></head>' +
    '<body data-doop-canvas-element="true" style="width:100%;height:100%;margin:0">' +
    '<p data-doop-drawing="text" data-name="Text" style="position:absolute;left:0;top:0;width:100%;height:100%;margin:0;' +
    'font:24px/1.4 Arial,sans-serif;color:#111;white-space:pre-wrap">test</p></body></html>'

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await page.evaluateOnNewDocument(() => {
      if (window !== window.top) return
      /* what a frame says down its port is held while the body says so, and then heard in its order */
      window.MessageChannel = class extends MessageChannel {
        constructor() {
          super()
          this.port1.addEventListener('message', (event) => {
            if (!document.body?.dataset.holdPort) return
            event.stopImmediatePropagation()
            document.body.dataset.held += ` ${event.data.event}`
            window.addEventListener(
              'release-port',
              () => this.port1.dispatchEvent(new MessageEvent('message', { data: event.data })),
              { once: true },
            )
          })
        }
      }
    })
    await openCanvasPage(page, [FRAME, SHAPE])
  })

  /** the screen point of design point (dx, dy) in the frame named `name` */
  async function textPoint(name: string, dx: number, dy: number) {
    return page.$eval(
      `iframe[title="${name}"]`,
      (el, dx, dy) => {
        const surface = el.closest('[data-frame-surface]')!
        const r = surface.getBoundingClientRect()
        const zoom = r.width / (surface as HTMLElement).offsetWidth
        return { x: r.left + dx * zoom, y: r.top + dy * zoom }
      },
      dx,
      dy,
    )
  }

  /** waits until the frame named `name` shows `text`: the runtime put the design in and listens */
  async function shown(name: string, text: string) {
    const frame = await (await page.waitForSelector(`iframe[title="${name}"]`))!.contentFrame()
    await frame.waitForFunction((text) => document.body?.textContent?.includes(text), {}, text)
  }

  async function doubleClickAndType(name: string, before: string, at: { x: number; y: number }, text: string) {
    /* a click before the design is in would reach an empty document, and nothing retries it */
    await shown(name, before)
    /* one double-click and nothing else: its first press picks the shape */
    await page.mouse.click(at.x, at.y, { count: 2 })
    const doc = await editingFrame(page, name)
    /* the runtime selects the whole text on the double-click */
    await doc.waitForFunction(() => getSelection()?.toString().length)
    await page.keyboard.type(text)
    return doc
  }

  it.each(['Escape', 'click away'])('keeps an incoming edit when leaving untouched text by %s', async (exit) => {
    const saves: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && request.url().endsWith('/api/frames/frame')) saves.push(request.postData()!)
    })
    const doc = await doubleClickAndType('Card', 'Edit me', await textPoint('Card', 70, 62), '')
    await page.evaluate(() => window.canvasPageHarness.patchFrame('frame', { html: '<p>Agent edit</p>' }))
    if (exit === 'Escape') await page.keyboard.press('Escape')
    else {
      const at = await textPoint('Card', 300, 450)
      await page.mouse.click(at.x, at.y)
    }
    await doc.waitForFunction(() => !document.querySelector('[contenteditable]'))
    await frameBarrier(page, 'iframe[title="Card"]')
    expect(saves).toEqual([])
    await shown('Card', 'Agent edit')
  })

  it.each(['middle-button pan', 'Shift-click'])(
    'returns keyboard shortcuts to the canvas after a %s',
    async (gesture) => {
      const doc = await doubleClickAndType('Card', 'Edit me', await textPoint('Card', 70, 62), 'typed')
      /* Both gestures keep the edited frame selected. Focus has to leave the
         iframe even though deselection won't end the edit for us. */
      const at = await textPoint('Card', 300, 450)
      if (gesture === 'middle-button pan') {
        await page.mouse.move(at.x, at.y)
        await page.mouse.down({ button: 'middle' })
        await page.mouse.move(at.x + 50, at.y, { steps: 4 })
        await page.mouse.up({ button: 'middle' })
      } else {
        await page.keyboard.down('Shift')
        await page.mouse.click(at.x, at.y)
        await page.keyboard.up('Shift')
      }
      await page.keyboard.press('r')
      expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('rectangle')
      expect(await doc.$eval('#copy', (p) => p.textContent)).toBe('typed')
    },
  )

  it.each(['Escape', 'peer lock'])('shows no other document without the final edit on %s', async (exit) => {
    const doc = await doubleClickAndType('Card', 'Edit me', await textPoint('Card', 70, 62), 'typed')
    await page.evaluate(() => {
      document.body.dataset.holdPort = 'true'
    })
    if (exit === 'Escape') await page.keyboard.press('Escape')
    else await page.evaluate(() => window.canvasPageHarness.patchFrame('frame', { locked: true }))
    await page.waitForSelector('body[data-held~="edited"][data-held~="settled"]')
    await page.evaluate(() => {
      const { frameHtml, patchFrame } = window.canvasPageHarness
      patchFrame('frame', { html: frameHtml('frame').replace('</p>', '</p><i>Peer edit</i>') })
    })
    /* long enough for it to be tried a few times */
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(await doc.$eval('body', (body) => body.textContent)).toBe('typed')
    await page.evaluate(() => {
      delete document.body.dataset.holdPort
      window.dispatchEvent(new Event('release-port'))
    })
    await shown('Card', 'typedPeer edit')
  })

  it('types over the selected text of a standalone text shape instead of running shortcuts', async () => {
    const doc = await doubleClickAndType('Text', 'test', await textPoint('Text', 20, 18), 'try me')
    expect(await doc.$eval('p', (p) => p.textContent)).toBe('try me')
    /* T, R and M are tool keys on the canvas: none of them ran */
    expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('select')
  })

  it('reports a double-click on text that does not open because the frame has a script', async () => {
    const scripted = FRAME.html.replace('Edit me</p>', 'Scripted</p><script>void 0</script>')
    await page.evaluate((html) => window.canvasPageHarness.patchFrame('frame', { html }), scripted)
    await shown('Card', 'Scripted')
    await frameBarrier(page, 'iframe[title="Card"]')
    const at = await textPoint('Card', 70, 62)
    await page.mouse.click(at.x, at.y, { count: 2 })
    await page.waitForFunction(() => window.canvasPageHarness.editFailures.length)
    expect(await page.evaluate(() => window.canvasPageHarness.editFailures)).toEqual([
      {
        what: 'Text not opened: its frame has a script',
        canvas_id: 'c',
        frame_id: 'frame',
        frame_here: true,
        shown: false,
      },
    ])
  })

  it('types over the selected text inside a frame instead of running shortcuts', async () => {
    const doc = await doubleClickAndType('Card', 'Edit me', await textPoint('Card', 70, 62), 'rect')
    expect(await doc.$eval('#copy', (p) => p.textContent)).toBe('rect')
    expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('select')
  })
})
