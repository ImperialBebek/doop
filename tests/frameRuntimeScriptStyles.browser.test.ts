import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot.ts'
import { fixtureUrl, pagePerTest } from './browser.ts'

type Message = { type: string; reqId?: string; html?: string }
type Fixture = { messages: Message[]; testReady: boolean }

/* A design script that writes its own <style> into the head once, as
   Tailwind's Play CDN (cdn.tailwindcss.com) does with the CSS it generates. */
const DESIGN =
  '<!doctype html><html><head><script>if(!document.getElementById("gen")){var s=document.createElement("style");' +
  's.id="gen";s.textContent=".box{width:40px}";document.head.appendChild(s)}</script></head>' +
  '<body><div class="box">x</div></body></html>'

describe.skipIf(!findBrowserPath())('frame runtime: styles a design script made', () => {
  const pages = pagePerTest()
  let page: Page
  let seq = 0
  beforeEach(async () => {
    seq = 0
    page = await pages.open()
    await page.goto(fixtureUrl('frameReplay.html'))
    await page.waitForFunction(
      () =>
        (window as unknown as Fixture).testReady &&
        (window as unknown as Fixture).messages.some((m) => m.type === 'doop:frame-ready'),
      { timeout: 60_000 },
    )
  }, 60_000)

  async function render(html: string): Promise<void> {
    const reqId = `req-${++seq}`
    await page.evaluate((message) => document.querySelector('iframe')!.contentWindow!.postMessage(message, '*'), {
      type: 'doop:html',
      html,
      reqId,
    })
    await page.waitForFunction(
      (reqId) =>
        (window as unknown as Fixture).messages.some((m) => m.type === 'doop:html-result' && m.reqId === reqId),
      {},
      reqId,
    )
  }
  const boxWidth = () =>
    page
      .frames()
      .find((f) => f !== page.mainFrame())!
      .evaluate(() => getComputedStyle(document.querySelector('.box')!).width)

  const boxBox = () =>
    page
      .frames()
      .find((f) => f !== page.mainFrame())!
      .evaluate(() => {
        const style = getComputedStyle(document.querySelector('.box')!)
        return [style.width, style.height]
      })

  it('lets an external script observe the initial design even when it loads after the morph', async () => {
    const script = `
      const observer = new MutationObserver(() => {
        observer.disconnect()
        const style = document.createElement('style')
        style.textContent = '.box{width:40px}'
        document.head.appendChild(style)
      })
      observer.observe(document.documentElement, { childList: true, subtree: true })
      setTimeout(() => window.scriptReady = true, 0)
    `
    const html = `<script src="data:text/javascript,${encodeURIComponent(script)}"></script><div class="box">x</div>`
    await render(html)
    const frame = page.frames().find((f) => f !== page.mainFrame())!
    await frame.waitForFunction(() => 'scriptReady' in window)
    expect(await boxWidth()).toBe('40px')
    await render(html)
    expect(await boxWidth()).toBe('40px')
  })

  it('never paints the full-width icon while a blocking head script is loading', async () => {
    const url = 'https://styles.invalid/generate.js'
    await page.setRequestInterception(true)
    page.on('request', (r) => {
      if (r.url() !== url) void r.continue()
    })
    const pending = page.waitForRequest(url)
    const frame = page.frames().find((f) => f !== page.mainFrame())!
    const html = `<head><script src="${url}"></script></head><body><svg class="box" viewBox="0 0 24 24"></svg></body>`
    await render(html)
    const request = await pending
    const loading = await frame.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return getComputedStyle(document.documentElement).opacity
    })
    const firstVisible = frame.evaluate(
      () =>
        new Promise<number>((resolve) => {
          function sample() {
            if (getComputedStyle(document.documentElement).opacity !== '0')
              resolve(document.querySelector('.box')!.getBoundingClientRect().width)
            else requestAnimationFrame(sample)
          }
          requestAnimationFrame(sample)
        }),
    )
    await render(html)
    await request.respond({
      contentType: 'application/javascript',
      body: `const observer = new MutationObserver(() => {
        observer.disconnect()
        document.head.appendChild(document.createElement('style')).textContent = '.box{width:18px}'
      })
      observer.observe(document.documentElement, { childList: true, subtree: true })`,
    })
    expect(await firstVisible).toBe(18)
    expect(loading).toBe('0')
  })

  it('reveals the frame after a script error without waiting for async scripts or hiding later edits', async () => {
    const url = 'https://styles.invalid/blocked.js'
    await page.setRequestInterception(true)
    page.on('request', (r) => {
      if (!r.url().startsWith(url)) void r.continue()
    })
    const pending = page.waitForRequest(url)
    const frame = page.frames().find((f) => f !== page.mainFrame())!
    const opacity = () => frame.evaluate(() => getComputedStyle(document.documentElement).opacity)
    const html = `<script async src="${url}?async"></script><script src="${url}"></script><div>design</div>`
    await render(html)
    expect(await opacity()).toBe('0')
    await (await pending).abort()
    await frame.waitForFunction(() => getComputedStyle(document.documentElement).opacity === '1', { timeout: 2000 })
    await render(`<script src="${url}?later"></script>${html}`)
    expect(await opacity()).toBe('1')
  })

  it('keeps them when the design is rendered again', async () => {
    await render(DESIGN)
    expect(await boxWidth()).toBe('40px')
    await render(DESIGN)
    expect(await boxWidth()).toBe('40px')
    await render(DESIGN.replace('>x<', '>y<'))
    expect(await boxWidth()).toBe('40px')
  })

  it("still drops and changes the design's own styles around them", async () => {
    const withOwn = (css: string) => DESIGN.replace('</head>', `<style>${css}</style></head>`)
    await render(withOwn('.box{height:7px}'))
    expect(await boxBox()).toEqual(['40px', '7px'])
    await render(withOwn('.box{height:9px}'))
    expect(await boxBox()).toEqual(['40px', '9px'])
    await render(DESIGN)
    expect(await boxBox()).toEqual(['40px', '18px'])
  })

  it('leaves them out of the document an edit saves', async () => {
    await render(DESIGN)
    await page.evaluate((message) => document.querySelector('iframe')!.contentWindow!.postMessage(message, '*'), {
      type: 'doop:edit',
      on: true,
    })
    const frame = page.frames().find((f) => f !== page.mainFrame())!
    await frame.click('.box')
    await page.keyboard.type(' edited')
    await page.evaluate(() => {
      ;(window as unknown as Fixture).messages = []
    })
    await page.evaluate((message) => document.querySelector('iframe')!.contentWindow!.postMessage(message, '*'), {
      type: 'doop:edit',
      on: false,
    })
    await page.waitForFunction(() => (window as unknown as Fixture).messages.some((m) => m.type === 'doop:edited'))
    const saved = await page.evaluate(
      () => (window as unknown as Fixture).messages.find((m) => m.type === 'doop:edited')!.html!,
    )
    expect(saved).toContain('edited')
    expect(saved).not.toContain('<style id="gen"')
    expect(await boxWidth()).toBe('40px')
  })

  it('takes a copy the new HTML brings as the one already there, not a second', async () => {
    await render(DESIGN)
    await render(DESIGN.replace('</head>', '<style id="gen">.box{width:40px}</style></head>'))
    const frame = page.frames().find((f) => f !== page.mainFrame())!
    expect(await frame.evaluate(() => document.querySelectorAll('style#gen').length)).toBe(1)
    expect(await boxWidth()).toBe('40px')
  })
})
