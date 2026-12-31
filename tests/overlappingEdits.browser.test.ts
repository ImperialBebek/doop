import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HTTPRequest, Page } from 'puppeteer-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { canvasPages } from '../shared/pages'
import type { ElementComment, Frame } from '../shared/types'
import { editingFrame, pagePerTest, serveBuilt, type BuiltServer } from './browser'
import { pageOpened } from './canvasPageFixture'
import { Client, freePort, startServer, type Server } from './harness'

/* A person and an agent at work in one frame, over a real server: what the person types is saved as a change to that
   text alone, so neither overwrites the other, and undo takes back only what the person did. */
describe.skipIf(!findBrowserPath())('a person and an agent in one frame', { timeout: 60_000 }, () => {
  const pages = pagePerTest()
  let web: BuiltServer
  let server: Server
  let owner: Client
  let agentKey: string

  const TEXT = 'font:32px/1.4 Arial;margin:40px'
  const HTML = `<!doctype html><html><body style="margin:0"><p style="${TEXT}">Headline</p><p style="${TEXT}">Price 10</p></body></html>`

  /** The requests held back on their way to the server, by a part of their address, until what they wait for is done. */
  const line = new Map<string, Promise<void>>()
  const SAVES = '/elements/'
  const READS = '/frame-views'
  /** The next saves are answered as not stored (server/db/writes/notSaved.ts), each with the seconds after which to ask again. */
  let notStored: string[] = []

  beforeAll(async () => {
    const port = await freePort()
    const onTheWay = async ({ url = '' }: IncomingMessage, response?: ServerResponse) => {
      for (const [part, done] of line) if (url.includes(part)) await done
      const again = url.includes(SAVES) ? notStored.shift() : undefined
      if (!again) return
      response!.writeHead(503, { 'Retry-After': again }).end(JSON.stringify({ code: 'not_saved' }))
      return url
    }
    web = await serveBuilt({
      '/api': { target: `http://localhost:${port}`, bypass: onTheWay },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
    })
    server = await startServer({ PORT: String(port), BETTER_AUTH_URL: web.origin, ANTHROPIC_API_KEY: '' })
    owner = await new Client(server).signUp('overlap@example.test', 'Person')
    await owner.put('/api/me/onboarding', { role: null, intent: null })
    agentKey = (await (await owner.post('/api/agent-keys', { name: 'Designer' })).json()).secret
  }, 120_000)
  afterAll(async () => {
    await server?.stop()
    await web?.close()
  })

  let canvasId: string
  let frameId: string
  let page: Page

  async function openCanvas(html = HTML) {
    canvasId = (await (await owner.post('/api/canvases', { name: 'Overlap' })).json()).id
    const input = { name: 'Card', x: 0, y: 0, width: 600, height: 400, html }
    frameId = ((await (await owner.post(`/api/canvases/${canvasId}/frames`, input)).json()) as Frame).id
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    const cookies = Array.from(owner.cookies, ([name, value]) => ({ name, value, domain: 'localhost' }))
    await page.browserContext().setCookie(...cookies)
    await page.goto(`${web.origin}/c/${canvasId}`)
    await shown('Price 10')
    await pageOpened(page)
  }
  beforeEach(() => {
    line.clear()
    notStored = []
  })
  /** keeps the requests from the server until the function it returns is called */
  function hold(part: string) {
    let arrive = () => {}
    line.set(part, new Promise((resolve) => (arrive = resolve)))
    return arrive
  }

  const card = async () => (await page.waitForSelector('iframe[title="Card"]'))!.contentFrame()
  const shown = async (text: string) =>
    (await card()).waitForFunction((text) => document.body?.textContent?.includes(text), {}, text)

  /** the frame's HTML as the server has it */
  async function heldHtml(): Promise<string> {
    const canvas = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as { frames: Frame[] }
    return canvas.frames[0]!.html
  }
  /** and without the ids and marks of the editor, and the line break after the doctype, which a browser writes */
  const savedHtml = async () =>
    (await heldHtml()).replace(/ data-doop-(?:id|text)="[^"]*"/g, '').replace(/^(<!doctype html>)\n/, '$1')
  /** its two texts */
  const saved = async () => Array.from((await savedHtml()).matchAll(/<p[^>]*>(.*?)<\/p>/g), ([, text]) => text!)

  async function agent(name: string, args: Record<string, unknown>) {
    const response = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${agentKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { frame_id: frameId, agent_name: 'Designer', ...args } },
      }),
    })
    return response.text()
  }

  /** a point of the frame on the screen */
  const at = (x: number, y: number) =>
    page.$eval(
      'iframe[title="Card"]',
      (el, x, y) => {
        const surface = el.closest<HTMLElement>('[data-frame-surface]')!
        const box = surface.getBoundingClientRect()
        const zoom = box.width / surface.offsetWidth
        return { x: box.left + x * zoom, y: box.top + y * zoom }
      },
      x,
      y,
    )

  type FrameDocument = Awaited<ReturnType<typeof editingFrame>>

  /** opens the text at a point of the frame with a double-click, a word of it selected */
  async function openText(x: number, y: number) {
    const point = await at(x, y)
    await page.mouse.click(point.x, point.y, { count: 2 })
    const doc = await editingFrame(page, 'Card')
    await doc.waitForFunction(() => getSelection()?.toString().length)
    return doc
  }
  const openHeadline = () => openText(70, 62)
  /** what the text says that is open for typing */
  const openedText = (doc: FrameDocument) =>
    doc.evaluate(() => document.querySelector('[contenteditable]')?.textContent ?? undefined)

  /** Until the editor has heard of it, the keys pressed next are the frame's. */
  async function endEdit() {
    await page.keyboard.press('Escape')
    await page.waitForFunction(
      () => document.activeElement?.tagName !== 'IFRAME' && !document.querySelector('[data-editing-outline]'),
    )
  }

  async function chord(key: 'z' | 'b' | 'i' | 'Enter') {
    await page.keyboard.down('Control')
    await page.keyboard.press(key)
    await page.keyboard.up('Control')
  }
  const undo = () => chord('z')

  it('goes on typing after a pause in which the text was saved', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    /* what the save sets off in the browser has happened too */
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await page.keyboard.type(' sale')
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
  })

  it('saves what is changed while the browser still reads back the change before', async () => {
    await openCanvas()
    const headline = await at(70, 62)
    await page.mouse.click(headline.x, headline.y)
    await page.waitForSelector('[data-element-outline]')

    const reads: HTTPRequest[] = []
    await page.setRequestInterception(true)
    page.on('request', (request) =>
      request.url().includes('/frame-views') ? reads.push(request) : void request.continue(),
    )
    await chord('b')
    await expect.poll(saved).toEqual(['<b>Headline</b>', 'Price 10'])
    await expect.poll(() => reads.length).toBeGreaterThan(0)
    await chord('i')
    /* on the paragraph or on its bold run, whichever the click has picked by now */
    await expect
      .poll(async () => (await saved())[0])
      .toMatch(/^<b[^>]*><i[^>]*>Headline<\/i><\/b>$|^<i[^>]*><b[^>]*>Headline<\/b><\/i>$/)
    await page.setRequestInterception(false)
  })

  it('keeps what an agent changes elsewhere in the frame while a person types', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    expect(await agent('edit_frame_html', { old_str: 'Price 10', new_str: 'Price 20' })).not.toContain('"isError":true')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await page.keyboard.type(' sale')
    await expect.poll(saved).toEqual(['Summer sale', 'Price 20'])
    await endEdit()
    await shown('Price 20')
    await shown('Summer sale')
  })

  it('undoes the typed text alone after an agent changed another part', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer sale')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
    expect(await agent('edit_frame_html', { old_str: 'Price 10', new_str: 'Price 20' })).not.toContain('"isError":true')
    await shown('Price 20')
    await undo()
    await expect.poll(saved).toEqual(['Headline', 'Price 20'])
    await shown('Headline')
  })

  it('leaves a text as it is when it has been changed since, and says why it cannot be undone', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer sale')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
    await agent('edit_frame_html', { old_str: 'Summer sale', new_str: 'Winter sale' })
    await shown('Winter sale')
    await undo()
    await page.waitForFunction(() => document.body.textContent.includes('This text has changed since'))
    expect(await saved()).toEqual(['Winter sale', 'Price 10'])
  })

  it('takes back one text after the other when two were typed in the same edit', async () => {
    await openCanvas()
    const doc = await openHeadline()
    await page.keyboard.type('Summer sale')
    const price = await at(70, 145)
    await page.mouse.click(price.x, price.y)
    await doc.waitForFunction(() => document.querySelector('[contenteditable]')?.textContent === 'Price 10')
    await page.keyboard.press('End')
    await page.keyboard.type('0')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 100'])
    await undo()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
    /* An undo is not taken before the editor has handled the answer to the last one, which nothing on the page shows.
       There is only this one left to take back. */
    const undoAgain = async () => {
      await undo()
      return saved()
    }
    await expect.poll(undoAgain).toEqual(['Headline', 'Price 10'])
  })

  it('does not have a text come in once more when its typing is taken back', async () => {
    const COMES_IN = '<style>@keyframes in { from { opacity: 0 } } p { animation: in 60s both }</style>'
    await openCanvas(HTML.replace('<body', `<head>${COMES_IN}</head><body`))
    const doc = await openHeadline()
    await page.keyboard.type('Summer')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    await undo()
    await shown('Headline')
    expect(await doc.evaluate(() => getComputedStyle(document.querySelector('p')!).opacity)).toBe('1')
  })

  it('goes on in the open text when an undo has nothing left to take back there', async () => {
    await openCanvas()
    const doc = await openHeadline()
    await page.keyboard.press('End')
    await page.keyboard.type(' sale')
    const price = await at(70, 145)
    await page.mouse.click(price.x, price.y)
    await doc.waitForFunction(() => document.querySelector('[contenteditable]')?.textContent === 'Price 10')
    await page.keyboard.press('End')
    await page.keyboard.type('5')
    for (let times = 0; times < 3; times++) await undo()
    await page.keyboard.type('0')
    await expect.poll(saved).toEqual(['Headline sale', 'Price 100'])
  })

  it('has an agent wait with a redesign until the person has finished typing', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    const redesign = async () => {
      const [, version] = /\\"version\\": ?\\"(\d+)\\"/.exec(await agent('get_frame', {})) ?? []
      expect(version).toBeDefined()
      return agent('set_frame_html', { version, html: HTML.replace('Headline', 'Redesigned') })
    }
    expect(await redesign()).toContain('Person is typing in this frame')
    await page.keyboard.type(' sale')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
    await expect.poll(redesign).not.toContain('"isError":true')
    expect(await saved()).toEqual(['Redesigned', 'Price 10'])
    await shown('Redesigned')
  })

  it('shows what an agent changes around the open text, which stays open with its caret', async () => {
    await openCanvas(HTML.replace(/(<p.*<\/p>)/, '<main>$1</main>'))
    const doc = await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowRight')

    await agent('edit_frame_html', { old_str: '<main>', new_str: `<main><p style="${TEXT}">Above</p>` })
    await shown('Above')
    expect(await openedText(doc)).toBe('Summer')
    await page.keyboard.type('1')
    await expect.poll(saved).toEqual(['Above', 'S1ummer', 'Price 10'])

    const [above, main] = /<p[^>]*>Above<\/p>(.*)<\/main>/.exec(await heldHtml())!
    await agent('edit_frame_html', { old_str: `<main>${above}`, new_str: `<section>${main}</section>` })
    await doc.waitForFunction(() => document.querySelector('section') && !document.querySelector('main'))
    expect(await openedText(doc)).toBe('S1ummer')
    await page.keyboard.type('2')
    await expect.poll(saved).toEqual(['S12ummer', 'Price 10'])
  })

  it('goes on from what an agent has made of a text, the open one and another', async () => {
    await openCanvas()
    const doc = await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    await agent('edit_frame_html', { old_str: 'Summer', new_str: 'Winter' })
    await agent('edit_frame_html', { old_str: 'Price 10', new_str: 'Price 20' })
    await shown('Winter')
    await shown('Price 20')
    await page.keyboard.type(' sale')
    await expect.poll(saved).toEqual(['Winter sale', 'Price 20'])
    const price = await at(70, 145)
    await page.mouse.click(price.x, price.y)
    await expect.poll(() => openedText(doc)).toBe('Price 20')
    await page.keyboard.press('End')
    await page.keyboard.type('0')
    await expect.poll(saved).toEqual(['Winter sale', 'Price 200'])
  })

  it('types on in the line the caret is in when an agent changes the line above, or the box around the text', async () => {
    await openCanvas(HTML.replace(/(<p.*<\/p>)/, '<main>$1</main>'))
    const doc = await openHeadline()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect.poll(savedHtml).toMatch(/Headline<div><br><\/div>/)
    await agent('edit_frame_html', { old_str: 'Headline', new_str: 'Our new headline' })
    await shown('Our new headline')
    await page.keyboard.type('Second')
    await expect.poll(savedHtml).toMatch(/Our new headline<div>Second<\/div>/)

    await page.keyboard.press('Enter')
    await expect.poll(savedHtml).toMatch(/<div>Second<\/div><div><br><\/div>/)
    const [, inside] = /<main>(.*)<\/main>/s.exec(await heldHtml())!
    await agent('edit_frame_html', { old_str: `<main>${inside}</main>`, new_str: `<section>${inside}</section>` })
    await doc.waitForFunction(() => document.querySelector('section') && !document.querySelector('main'))
    await page.keyboard.type('Third')
    await expect.poll(savedHtml).toMatch(/<div>Second<\/div><div>Third<\/div>/)
  })

  it('types on at the end of a line when an agent adds another below it', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.press('End')
    await agent('edit_frame_html', { old_str: 'Headline', new_str: 'Our headline<br>And more' })
    await shown('And more')
    await page.keyboard.type(' today')
    await expect.poll(savedHtml).toMatch(/Our headline today<br>And more/)
  })

  it('types over all of a text when an agent made it longer after it was opened', async () => {
    await openCanvas()
    await openHeadline()
    await agent('edit_frame_html', { old_str: 'Headline', new_str: 'Headline for the launch' })
    await shown('Headline for the launch')
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
  })

  it('leaves a word alone that is being put together with an input method while an agent changes its text', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.press('End')
    const keyboard = await page.createCDPSession()
    const compose = (text: string) =>
      keyboard.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await compose('にほ')
    /* what there is of it is saved, in case the tab is closed */
    await expect.poll(saved).toEqual(['Headlineにほ', 'Price 10'])
    await agent('edit_frame_html', { old_str: 'Headline', new_str: 'My headline' })
    await agent('edit_frame_html', { old_str: 'Price 10', new_str: 'Price 20' })
    await shown('Price 20')
    await compose('にほん')
    await keyboard.send('Input.insertText', { text: '日本' })
    await expect.poll(saved).toEqual(['Headline日本', 'Price 20'])
  })

  it('undoes only what was typed in a text whose characters are in more nodes than a document has them in', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.press('Home')
    await page.keyboard.down('Shift')
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
    await page.keyboard.up('Shift')
    await chord('b')
    await chord('b')
    await endEdit()
    await agent('edit_frame_html', { old_str: 'Price 10', new_str: 'Price 20' })
    await shown('Price 20')
    const doc = await openHeadline()
    await undo()
    await undo()
    expect(await openedText(doc)).toBe('Headline')
    await endEdit()
    await expect.poll(saved).toEqual(['Headline', 'Price 20'])
  })

  it('takes nothing out of what an agent has made of a text when typing is undone in it', async () => {
    await openCanvas()
    const doc = await openHeadline()
    await page.keyboard.press('End')
    await page.keyboard.type(' abc')
    await expect.poll(saved).toEqual(['Headline abc', 'Price 10'])
    await agent('edit_frame_html', { old_str: 'Headline abc', new_str: 'My new Headline here' })
    await shown('My new Headline here')
    await undo()
    expect(await openedText(doc)).toBe('My new Headline here')
    /* and what is typed from now on can be taken back */
    await page.keyboard.type('!')
    expect(await openedText(doc)).toBe('My new Headline here!')
    await undo()
    await undo()
    expect(await openedText(doc)).toBe('My new Headline here')
    await endEdit()
    await expect.poll(saved).toEqual(['My new Headline here', 'Price 10'])
  })

  it('takes nothing out of a text that was put back since it was typed in', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    await endEdit()
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    await undo()
    await expect.poll(saved).toEqual(['Headline', 'Price 10'])
    await shown('Headline')
    const doc = await openHeadline()
    await undo()
    await undo()
    expect(await openedText(doc)).toBe('Headline')
  })

  it('keeps what a person types in a text while an agent changes it, and says so', async () => {
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    const arrive = hold(SAVES)
    await page.keyboard.type(' sale')
    await agent('edit_frame_html', { old_str: 'Summer', new_str: 'Winter' })
    arrive()
    await page.waitForFunction(() => document.body.textContent.includes('Your version was kept'))
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
  })

  it('closes a text that an agent has removed, and deletes nothing else on Backspace', async () => {
    await openCanvas()
    const doc = await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    const [, headline] = /(<p[^>]*>Summer<\/p>)/.exec(await heldHtml())!
    await agent('edit_frame_html', { old_str: headline, new_str: '' })
    await doc.waitForFunction(() => document.querySelectorAll('p').length === 1)
    expect(await openedText(doc)).toBeUndefined()
    /* nothing is selected, in the edit or after it: there is nothing to delete */
    for (const key of ['Backspace', 'Delete'] as const) await page.keyboard.press(key)
    await endEdit()
    for (const key of ['Backspace', 'Delete'] as const) await page.keyboard.press(key)
    await openHeadline()
    await page.keyboard.press('End')
    await page.keyboard.type('0')
    await expect.poll(saved).toEqual(['Price 100'])
  })

  it('selects and opens what the person clicks after an agent has removed the open text', async () => {
    await openCanvas()
    const SECOND = { name: 'Second', x: 350, y: 450, width: 600, height: 400 }
    await owner.post(`/api/canvases/${canvasId}/frames`, { ...SECOND, html: HTML.replace('Headline', 'Other') })
    await page.waitForSelector('iframe[title="Second"]')
    const doc = await openHeadline()
    /* it gets its id as it is opened, and an agent that had read it before would quote it without */
    await expect.poll(heldHtml).toMatch(/data-doop-id="\w+">Headline</)
    const [headline] = /<p[^>]*>Headline<\/p>/.exec(await heldHtml())!
    await agent('edit_frame_html', { old_str: headline, new_str: '' })
    await doc.waitForFunction(() => document.querySelectorAll('p').length === 1)
    const other = await at(420, 512)
    await page.mouse.click(other.x, other.y, { count: 2 })
    const second = await editingFrame(page, 'Second')
    await second.waitForFunction(() => getSelection()?.toString() === 'Other')
  })

  describe('a text that an agent locks while words typed in it are not saved yet', () => {
    const LOCK = ' data-doop-locked="true"'
    async function lockHeadline() {
      const [tag] = /<p[^>]*>(?=Summer)/.exec(await heldHtml())!
      await agent('edit_frame_html', { old_str: tag, new_str: tag.replace('>', `${LOCK}>`) })
    }
    const isTold = () => page.evaluate(() => document.body.textContent.includes('Your version was kept'))

    it('is closed, and keeps the lock and the words', async () => {
      await openCanvas()
      const doc = await openHeadline()
      await page.keyboard.type('Summer')
      await expect.poll(saved).toEqual(['Summer', 'Price 10'])
      await lockHeadline()
      /* no pause in which it would be saved */
      while ((await openedText(doc)) !== undefined) await page.keyboard.type('!')
      await expect.poll(heldHtml).toMatch(/Summer!+</)
      expect(await heldHtml()).toContain(LOCK)
      expect(await isTold()).toBe(false)
    })

    it('keeps the lock also where the browser has not heard of it', async () => {
      await openCanvas()
      const doc = await openHeadline()
      await page.keyboard.type('Summer')
      await expect.poll(saved).toEqual(['Summer', 'Price 10'])
      const arrive = hold(READS)
      await page.keyboard.type(' sale')
      await lockHeadline()
      await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
      expect(await heldHtml()).toContain(LOCK)
      expect(await openedText(doc)).toBe('Summer sale')
      arrive()
      await doc.waitForFunction(() => !document.querySelector('[contenteditable]'))
      expect(await heldHtml()).toContain(LOCK)
      expect(await isTold()).toBe(false)
    })
  })

  it('takes back an image dragged into a text from another page', async () => {
    const PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    await openCanvas()
    await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    const devtools = await page.createCDPSession()
    const data = { items: [{ mimeType: 'text/html', data: `<img src="${PNG}">` }], dragOperationsMask: 1 }
    const point = await at(120, 62)
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const)
      await devtools.send('Input.dispatchDragEvent', { type, ...point, data })
    /* as a file of the canvas */
    await expect.poll(savedHtml).toMatch(/<img src="[^"]*\/a\/[\w-]+\.png">/)
    await endEdit()
    await undo()
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
  })

  it('styles a layer during a text edit in the stylesheet an agent has changed meanwhile', async () => {
    const css = (color: string) => `<style>p { color: ${color} }</style>`
    const price = `<p id="price" style="${TEXT}">`
    await openCanvas(HTML.replace('<body', `<head>${css('red')}</head><body`).replace(/<p[^>]*>(?=Price)/, price))
    const doc = await openHeadline()
    await page.keyboard.type('Summer')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
    await agent('edit_frame_html', { old_str: css('red'), new_str: css('green') })
    await doc.waitForFunction(() => getComputedStyle(document.querySelector('p')!).color === 'rgb(0, 128, 0)')
    await page.waitForSelector(`[data-row-key="${frameId}|#price"]`)
    await page.click(`[data-row-key="${frameId}|#price"]`)
    await page.waitForSelector('input[aria-label="Font size"]')
    await page.click('input[aria-label="Font size"]', { count: 3 })
    await page.keyboard.type('40')
    await page.keyboard.press('Enter')
    await expect.poll(savedHtml).toMatch(/<p id="price" style="[^"]*40px/)
    expect(await savedHtml()).toContain(css('green'))
    expect(await saved()).toEqual(['Summer', 'Price 10'])
  })

  it.each<[string, () => Promise<unknown>]>([
    ['another page of the canvas is opened', () => page.click('[data-page-id="other"] button')],
    [
      'the canvas is left',
      () =>
        page.evaluate(() => {
          history.pushState(null, '', '/')
          window.dispatchEvent(new PopStateEvent('popstate'))
        }),
    ],
    [
      'the tab is closed',
      /* unlike a plain close, this one returns while the tab is still there */
      () =>
        Promise.all([
          new Promise<void>((resolve) => page.once('close', () => resolve())),
          page.close({ runBeforeUnload: true }),
        ]),
    ],
  ])('saves what was typed right before %s', async (_what, leave) => {
    await openCanvas()
    const expectedPages = canvasPages({ id: canvasId })
    const pages = [...expectedPages, { id: 'other', name: 'Other' }]
    await owner.put(`/api/canvases/${canvasId}/pages`, { pages, expectedPages })
    await page.waitForSelector('[data-page-id="other"]')
    await openHeadline()
    /* from here on, what is typed waits for nothing but a pause */
    await expect.poll(heldHtml).toContain('data-doop-id')
    await page.keyboard.type('Summer sale')
    await leave()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
  })

  it('saves what was typed when the tab is closed before the server has answered', async () => {
    await openCanvas()
    const arrive = hold(SAVES)
    await openHeadline()
    await page.keyboard.type('Summer sale')
    await endEdit()
    await page.close()
    arrive()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
  })

  it.each([
    ['is sent again', '1', async () => {}],
    ['is not sent again before the tab is closed', '10', () => page.close()],
  ])('saves what was typed though it was not stored at first and %s', async (_when, seconds, meanwhile) => {
    await openCanvas()
    await openHeadline()
    await expect.poll(heldHtml).toContain('data-doop-id')
    notStored = [seconds]
    const refused = page.waitForResponse((response) => response.status() === 503)
    await page.keyboard.type('Summer sale')
    await endEdit()
    await refused
    await meanwhile()
    await expect.poll(saved).toEqual(['Summer sale', 'Price 10'])
  })

  describe('a layer picked while an agent changes the frame', () => {
    const paragraph = (text: string, id = '') => `<p${id && ` data-doop-id="${id}"`} style="${TEXT}">${text}</p>`
    const HEADLINE = paragraph('Headline')
    const WITH_ID = HTML.replace(HEADLINE, paragraph('Headline', 'head01'))

    async function click(x: number, y: number) {
      const point = await at(x, y)
      await page.mouse.click(point.x, point.y)
    }
    const outlines = () => page.$$eval('[data-element-outline],[data-picked-element]', (marks) => marks.length)
    const pause = () => new Promise((resolve) => setTimeout(resolve, 1000))
    /** picks the headline, the first text of the frame; a click has picked once it can be no double-click any more */
    async function pickHeadline() {
      await click(70, 62)
      await page.waitForSelector('[data-element-outline]')
      await pause()
    }
    async function edit(old_str: string, new_str: string) {
      expect(await agent('edit_frame_html', { old_str, new_str })).not.toContain('"isError":true')
    }
    const COMMANDS: [string, () => Promise<unknown>][] = [
      ['Delete', () => page.keyboard.press('Delete')],
      ['Ctrl+B', () => chord('b')],
    ]

    it.each(COMMANDS)('is let go of when another is added above it, and %s changes nothing', async (_name, command) => {
      await openCanvas()
      await pickHeadline()
      await edit(HEADLINE, paragraph('Above') + HEADLINE)
      await shown('Above')
      await expect.poll(outlines).toBe(0)
      await command()
      await pause()
      expect(await saved()).toEqual(['Above', 'Headline', 'Price 10'])
    })

    it.each(COMMANDS)('is let go of when it is removed, and %s changes nothing', async (_name, command) => {
      await openCanvas()
      await pickHeadline()
      await edit(HEADLINE, '')
      await expect.poll(outlines).toBe(0)
      expect(await page.$('[data-frame-selection]')).toBeNull()
      await command()
      await pause()
      expect(await saved()).toEqual(['Price 10'])
    })

    it('is the only one Delete can take when it is pressed as soon as the frame shows that it is removed', async () => {
      await openCanvas()
      await pickHeadline()
      const doc = await card()
      await edit(HEADLINE, '')
      await doc.waitForFunction(() => !document.body.textContent.includes('Headline'))
      await page.keyboard.press('Delete')
      await pause()
      expect(await saved()).toEqual(['Price 10'])
    })

    it.each([
      ['removed', '', ['Price 10']],
      ['given one above it', paragraph('Above') + HEADLINE, ['Above', 'Price 10']],
    ])(
      'is the only one Delete can take when it is %s and the browser has not read that yet',
      async (_what, now, others) => {
        await openCanvas()
        await pickHeadline()
        const arrive = hold(READS)
        const reading = page.waitForRequest((request) => request.url().includes(READS))
        await edit(HEADLINE, now)
        await reading
        await page.keyboard.press('Delete')
        arrive()
        await pause()
        expect((await saved()).filter((text) => text !== 'Headline')).toEqual(others)
      },
    )

    it('is followed by its id, and takes the commands', async () => {
      await openCanvas(WITH_ID)
      await pickHeadline()
      await edit('<p data-doop-id="head01"', `${paragraph('Above')}<p data-doop-id="head01"`)
      await shown('Above')
      await pause()
      expect(await outlines()).toBe(1)
      await chord('b')
      await expect.poll(saved).toEqual(['Above', '<b>Headline</b>', 'Price 10'])
      await edit(paragraph('Above'), paragraph('Above') + paragraph('Second'))
      await shown('Second')
      await pause()
      await page.keyboard.press('Delete')
      await expect.poll(saved).toEqual(['Above', 'Second', 'Price 10'])
    })

    it('is let go of when it is removed though it has an id', async () => {
      await openCanvas(WITH_ID)
      await pickHeadline()
      await edit(paragraph('Headline', 'head01'), '')
      await expect.poll(outlines).toBe(0)
      await page.keyboard.press('Delete')
      await pause()
      expect(await saved()).toEqual(['Price 10'])
    })

    it('is let go of alone when several are picked and the others can be followed', async () => {
      await openCanvas(WITH_ID)
      await pickHeadline()
      await page.keyboard.down('Shift')
      await click(70, 145)
      await page.keyboard.up('Shift')
      await expect.poll(outlines).toBe(2)
      await edit('<p data-doop-id="head01"', `${paragraph('Above')}<p data-doop-id="head01"`)
      await expect.poll(outlines).toBe(1)
      await page.keyboard.press('Delete')
      await expect.poll(saved).toEqual(['Above', 'Price 10'])
    })

    it('stays picked through edits made here, their undo and redo, and a comment of somebody else', async () => {
      await openCanvas()
      await pickHeadline()
      await chord('b')
      await expect.poll(saved).toEqual(['<b>Headline</b>', 'Price 10'])
      await pause()
      await undo()
      await expect.poll(saved).toEqual(['Headline', 'Price 10'])
      await page.keyboard.down('Shift')
      await undo()
      await page.keyboard.up('Shift')
      await expect.poll(saved).toEqual(['<b>Headline</b>', 'Price 10'])
      const about = { selector: 'body > p:nth-of-type(2)', snippet: '', text: 'Too much?', x: 70, y: 145 }
      expect((await owner.post(`/api/frames/${frameId}/comments`, about)).status).toBe(200)
      await page.waitForSelector('[data-comment-pin]')
      await expect.poll(heldHtml).toContain('data-doop-id')
      await pause()
      expect(await outlines()).toBe(1)
      await page.keyboard.press('Delete')
      await expect.poll(saved).toEqual(['Price 10'])
    })

    it.each([
      ['on the layer when that has an id', WITH_ID, 'head01'],
      ['on the frame when nobody can say where the layer is', HTML, undefined],
    ])('keeps the comment that is being written, %s', async (_where, html, elementId) => {
      const headline = paragraph('Headline', elementId)
      await openCanvas(html)
      await page.keyboard.press('c')
      await click(70, 62)
      await page.waitForSelector('textarea[placeholder="Leave a comment on this element…"]')
      await page.keyboard.type('Shorter')
      await edit(headline, paragraph('Above') + headline)
      await shown('Above')
      await pause()
      await page.keyboard.type(' please')
      const posted = page.waitForResponse((response) => response.url().endsWith(`/frames/${frameId}/comments`))
      await chord('Enter')
      const comment = (await (await posted).json()) as ElementComment
      expect(comment.text).toBe('Shorter please')
      expect(comment.elementId).toBe(elementId)
    })
  })

  const PRICE = `<p style="${TEXT}">Price 10</p>`
  const inBody = (body: string) => `<!doctype html><html><head></head><body style="margin:0">${body}</body></html>`

  it('types in a text under a tag with a colon or a dot in its name', async () => {
    const named = (first: string, second: string) =>
      inBody(
        `<o:p style="display:block;${TEXT}">${first}</o:p>` +
          `<x-a.b style="display:block"><p style="${TEXT}">${second}</p></x-a.b>${PRICE}`,
      )
    await openCanvas(named('One', 'Two'))
    await openHeadline()
    await page.keyboard.type('First')
    await endEdit()
    await openText(70, 145)
    await page.keyboard.type('Second')
    await endEdit()
    await expect.poll(savedHtml).toBe(named('First', 'Second'))
  })

  it('opens the text double-clicked while the frame is read again after a save', async () => {
    await openCanvas()
    const doc = await openHeadline()
    const arrive = hold(READS)
    const reading = page.waitForRequest((request) => request.url().includes(READS))
    await page.keyboard.type('Summer')
    await endEdit()
    await reading
    const price = await at(70, 145)
    await page.mouse.click(price.x, price.y, { count: 2 })
    arrive()
    await expect.poll(() => openedText(doc)).toBe('Price 10')
    await expect.poll(saved).toEqual(['Summer', 'Price 10'])
  })

  it('types in the text that was clicked when several carry the same HTML id', async () => {
    const twice = (first: string, second: string) =>
      inBody(`<p id="text" style="${TEXT}">${first}</p><p id="text" style="${TEXT}">${second}</p>${PRICE}`)
    await openCanvas(twice('One', 'Two'))
    await openText(70, 145)
    await page.keyboard.type('Second')
    await endEdit()
    await expect.poll(savedHtml).toBe(twice('One', 'Second'))
  })

  it('keeps the blank line a preformatted text begins with through an undo', async () => {
    const html = inBody(`<pre style="${TEXT}">\n\nnpm start</pre>${PRICE}`)
    await openCanvas(html)
    await openText(70, 105)
    await page.keyboard.press('End')
    await page.keyboard.type(' now')
    await endEdit()
    await expect.poll(savedHtml).toContain('npm start now')
    await undo()
    await expect.poll(savedHtml).toBe(html)
  })

  it('saves a list made of a button in a paragraph, which no markup of the button alone can say', async () => {
    const button = inBody(`<p style="${TEXT}">Go: <a style="display:inline-block">Buy now</a></p>${PRICE}`)
    await openCanvas(button)
    await openText(140, 62)
    await page.click('button[aria-label="Bulleted list"]')
    await expect.poll(savedHtml).toMatch(/<ul[^>]*><li>Buy now<\/li><\/ul>/)
    await endEdit()
    await undo()
    await expect.poll(savedHtml).toBe(button)
  })
})
