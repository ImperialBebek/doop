import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Page, HTTPRequest } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot.ts'
import { fixtureUrl, pagePerTest } from './browser.ts'

type ReplayEvent = { type: number; data: { isAttachIframe?: boolean } }
declare global {
  interface Window {
    events: ReplayEvent[]
    messages: { type: string; html?: string }[]
    testReady: boolean
    startReplay: (privacy?: Record<string, unknown>) => void
    stopReplay: () => void
    snapshot: () => void
    renderReplay: (events: ReplayEvent[]) => void
    addFrame: (attribute?: string) => void
    heldTimers: Map<number, () => void>
  }
}

// DOM emulators do not enforce opaque origins or exercise rrweb's real bridge.
describe.skipIf(!findBrowserPath())('sandboxed frame replay', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.goto(fixtureUrl('frameReplay.html'))
    await page.waitForFunction(() => window.testReady && window.messages.some((m) => m.type === 'doop:frame-ready'), {
      timeout: 60_000,
    })
  }, 60_000)

  /** The recorder the frame downloads: its own file in the build, named
   *  recorder-<hash>.js (the page's posthog-recorder chunk is another file). */
  const isRecorder = (request: HTTPRequest) => /\/recorder-[\w-]+\.js$/.test(new URL(request.url()).pathname)

  async function render(html: string, index = 0) {
    await page.evaluate(
      (html, index) => {
        document.querySelectorAll('iframe')[index]!.contentWindow!.postMessage({ type: 'doop:html', html }, '*')
      },
      html,
      index,
    )
  }
  async function captured(text: string) {
    await page.waitForFunction((text) => JSON.stringify(window.events).includes(text), {}, text)
  }
  async function saveDesign() {
    await page.evaluate(() => {
      const target = document.querySelector('iframe')!.contentWindow!
      target.postMessage({ type: 'doop:style', selector: 'h1', styles: { color: 'red' } }, '*')
      target.postMessage({ type: 'doop:settle', reqId: 'save' }, '*')
    })
    await page.waitForFunction(() => window.messages.some((m) => m.type === 'doop:edited'))
    return page.evaluate(() => window.messages.find((m) => m.type === 'doop:edited')!.html!)
  }
  /** A frame showing a design with the recorder running in it and the design captured. */
  async function recordDesign() {
    await page.evaluate(() => window.startReplay())
    await render('<h1>Streamed design</h1>')
    await captured('Streamed design')
  }

  it('captures rendered content and mutations while preserving the sandbox and masking', async () => {
    await render('<h1>Initial design</h1>')
    // Hold the recorder download while a design streams in. The frame's
    // script activation pass must leave the loader and its onload intact.
    await page.setRequestInterception(true)
    let release!: (request: HTTPRequest) => void
    const download = new Promise<HTTPRequest>((resolve) => {
      release = resolve
    })
    let attempts = 0
    const onRequest = (request: HTTPRequest) => {
      if (isRecorder(request)) {
        attempts++
        if (attempts === 1) void request.abort('failed')
        else release(request)
      } else void request.continue()
    }
    page.on('request', onRequest)
    await page.evaluate(() => window.startReplay())
    const request = await download
    await render('<h1>Initial design while loading</h1>')
    const child = page.frames().find((f) => f !== page.mainFrame())!
    await child.waitForFunction(() => document.querySelector('h1')?.textContent === 'Initial design while loading')
    // Save while the loader is pending. Even a design-owned script carrying
    // the same attribute must survive and retain its normal execution behavior.
    await child.evaluate(() => {
      const content = document.createElement('div')
      content.setAttribute('data-doop-replay', '')
      content.textContent = 'Preserve design content'
      document.body.appendChild(content)
      const script = document.createElement('script')
      script.setAttribute('data-doop-replay', '')
      script.textContent = 'window.designScriptRan = true'
      document.body.appendChild(script)
    })
    const saved = await saveDesign()
    expect(saved).toContain('<div data-doop-replay="">Preserve design content</div>')
    expect(saved).toContain('<script data-doop-replay="">window.designScriptRan = true</script>')
    expect(saved).not.toContain(new URL(request.url()).pathname)
    await page.evaluate(() => {
      window.messages = window.messages.filter((m) => m.type !== 'doop:edited')
    })
    await request.continue()
    await captured('Initial design while loading')
    expect(attempts).toBe(2)
    page.off('request', onRequest)
    await page.setRequestInterception(false)
    expect(await page.evaluate(() => document.querySelector('iframe')!.contentDocument)).toBeNull()
    await render(
      '<h1>Streamed design</h1><input type="password" value="password-secret"><input type="email" value="email-secret@example.com"><p class="ph-mask">masked-secret</p><p class="ph-no-capture">blocked-secret</p>',
    )
    await captured('Streamed design')
    const events = await page.evaluate(() => JSON.stringify(window.events))
    for (const secret of ['password-secret', 'email-secret', 'masked-secret', 'blocked-secret']) {
      expect(events).not.toContain(secret)
    }
    expect(await page.evaluate(() => window.events.some((e) => e.data?.isAttachIframe))).toBe(true)
  })

  it('renders the captured frame content in the actual replay player', async () => {
    await recordDesign()
    await page.waitForFunction(() => window.events.some((e) => e.data?.isAttachIframe))
    const events = await page.evaluate(() => window.events)
    const replay = await pages.open()
    await replay.goto(fixtureUrl('frameReplay.html'))
    await replay.waitForFunction(() => window.testReady)
    await replay.evaluate((events) => window.renderReplay(events), events)
    await replay.waitForFunction(() => {
      const outer = document.querySelector('iframe')?.contentDocument
      return outer
        ?.querySelector<HTMLIFrameElement>('iframe[data-doop-frame]')
        ?.contentDocument?.body.textContent?.includes('Streamed design')
    })
  })

  it('records a frame moved in the page again, as a parked frame is (useParkedFrames)', async () => {
    await recordDesign()
    await page.waitForFunction(() => window.events.some((e) => e.data?.isAttachIframe))
    /* out to a holder and back, as a far frame goes: the document stays, never reloaded */
    await page.evaluate(() => {
      type Mover = { moveBefore(node: Node, child: Node | null): void }
      const frame = document.querySelector('iframe')!
      const holder = document.body.appendChild(document.createElement('div'))
      ;(holder as unknown as Mover).moveBefore(frame, null)
      ;(document.body as unknown as Mover).moveBefore(frame, holder)
    })
    await render('<h1>Back from the park</h1>')
    await captured('Back from the park')
    const events = await page.evaluate(() => window.events)
    const replay = await pages.open()
    await replay.goto(fixtureUrl('frameReplay.html'))
    await replay.waitForFunction(() => window.testReady)
    await replay.evaluate((events) => window.renderReplay(events), events)
    await replay.waitForFunction(() => {
      const outer = document.querySelector('iframe')?.contentDocument
      return outer
        ?.querySelector<HTMLIFrameElement>('iframe[data-doop-frame]')
        ?.contentDocument?.body.textContent?.includes('Back from the park')
    })
  })

  it('records nothing in a parked frame, and records it afresh once it is back', async () => {
    await recordDesign()
    await page.waitForFunction(() => window.events.some((e) => e.data?.isAttachIframe))
    type Mover = { moveBefore(node: Node, child: Node | null): void }
    await page.evaluate(() => {
      const park = document.body.appendChild(document.createElement('div'))
      park.setAttribute('data-doop-park', '')
      ;(park.appendChild(document.createElement('div')) as unknown as Mover).moveBefore(
        document.querySelector('iframe')!,
        null,
      )
    })
    await render('<h1>Edited while parked</h1>')
    const child = page.frames().find((f) => f !== page.mainFrame())!
    await child.waitForFunction(() => document.body.textContent === 'Edited while parked')
    /* the frame posts what it records as soon as its page changes: a recorder still running would have by now */
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)))
    expect(await page.evaluate(() => JSON.stringify(window.events))).not.toContain('Edited while parked')
    await page.evaluate(() => {
      ;(document.body as unknown as Mover).moveBefore(document.querySelector('iframe')!, null)
    })
    /* back home, its page as it now is */
    await captured('Edited while parked')
    await render('<h1>Back from the park</h1>')
    await captured('Back from the park')
    const events = await page.evaluate(() => window.events)
    const replay = await pages.open()
    await replay.goto(fixtureUrl('frameReplay.html'))
    await replay.waitForFunction(() => window.testReady)
    await replay.evaluate((events) => window.renderReplay(events), events)
    await replay.waitForFunction(() => {
      const outer = document.querySelector('iframe')?.contentDocument
      return outer
        ?.querySelector<HTMLIFrameElement>('iframe[data-doop-frame]')
        ?.contentDocument?.body.textContent?.includes('Back from the park')
    })
  })

  it('keeps recording infrastructure out of saved frame HTML', async () => {
    await recordDesign()
    const html = await saveDesign()
    expect(html).toContain('Streamed design')
    expect(html).not.toContain('data-doop-replay')
    expect(html).not.toContain('data-v-boot')
    expect(html).not.toContain('__PosthogExtensions__')
  })

  it('reattaches existing frames after parent checkouts and records frames mounted later', async () => {
    await recordDesign()
    await page.evaluate(() => {
      window.events = []
      window.snapshot()
    })
    await captured('Streamed design')
    await page.evaluate(() => window.addFrame())
    await page.waitForFunction(() => window.messages.filter((m) => m.type === 'doop:frame-ready').length === 2)
    await render('<h1>Presentation frame</h1>', 1)
    await captured('Presentation frame')
  })

  it('records prototype player screens', async () => {
    await recordDesign()
    await page.evaluate(() => window.addFrame('data-doop-proto-frame'))
    await page.waitForFunction(() => window.messages.filter((m) => m.type === 'doop:frame-ready').length === 2)
    await render('<h1>Prototype screen</h1>', 1)
    await captured('Prototype screen')
    const frame = await page.evaluate(
      () => JSON.stringify(window.events).match(/"data-doop-proto-frame":""[^}]*}/)?.[0],
    )
    expect(frame).toContain('"sandbox":"allow-same-origin"')
    expect(frame).not.toContain('srcdoc')
  })

  it('stops child recording, resumes with current content, and applies updated privacy settings', async () => {
    await recordDesign()
    await page.evaluate(() => window.stopReplay())
    await page.evaluate(() => {
      window.messages = []
      window.events = []
    })
    await render('<h1>While stopped</h1>')
    const child = page.frames().find((f) => f !== page.mainFrame())!
    await child.waitForFunction(() => document.body.textContent === 'While stopped')
    expect(await page.evaluate(() => window.messages.filter((m) => m.type === 'rrweb'))).toEqual([])
    await page.evaluate(() => window.startReplay({ maskTextSelector: 'h1' }))
    await page.waitForFunction(() => window.events.some((e) => e.data?.isAttachIframe))
    expect(await page.evaluate(() => JSON.stringify(window.events))).not.toContain('While stopped')
    await render('<p>Resumed design</p>')
    await captured('Resumed design')
  })

  it('bounds failed downloads and cancels pending retries when recording stops', async () => {
    await page.setRequestInterception(true)
    let attempts = 0
    const onRequest = (request: HTTPRequest) => {
      if (isRecorder(request)) {
        attempts++
        void request.abort('failed')
      } else void request.continue()
    }
    page.on('request', onRequest)
    try {
      await page.evaluate(() => window.startReplay())
      await vi.waitFor(() => expect(attempts).toBe(3), { timeout: 3000 })
      // Checkpoints must not bypass an exhausted retry budget.
      await page.evaluate(() => window.snapshot())
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1100)))
      expect(attempts).toBe(3)

      // A new generation gets a fresh budget, so its first failure schedules a
      // 250ms retry. Hold the frame's timers: a slow runner must not let that
      // retry fire before stopReplay gets its chance to cancel it.
      const child = page.frames().find((f) => f !== page.mainFrame())!
      await child.evaluate(() => {
        /* only the retry's first backoff (250ms) is held; every other timer
           of the frame runs as usual. Held ids sit far above the browser's
           own, so clearing a real timer never touches a held one. */
        const held = new Map<number, () => void>()
        const realSet = window.setTimeout.bind(window)
        const realClear = window.clearTimeout.bind(window)
        let next = 1_000_000_000
        window.setTimeout = ((callback: () => void, delay?: number, ...rest: unknown[]) => {
          if (delay !== 250) return realSet(callback, delay, ...rest)
          held.set(++next, callback)
          return next
        }) as typeof setTimeout
        window.clearTimeout = ((id?: number) => {
          if (id !== undefined && held.has(id)) held.delete(id)
          else realClear(id)
        }) as typeof clearTimeout
        window.heldTimers = held
      })
      await page.evaluate(() => {
        window.stopReplay()
        window.startReplay()
      })
      await vi.waitFor(() => expect(attempts).toBe(4))
      await child.waitForFunction(
        () => !document.querySelector('script[data-doop-replay]') && window.heldTimers.size === 1,
      )
      await page.evaluate(() => window.stopReplay())
      await child.waitForFunction(() => window.heldTimers.size === 0)
      expect(attempts).toBe(4)
      expect(await page.evaluate(() => window.messages.filter((m) => m.type === 'rrweb'))).toEqual([])
    } finally {
      page.off('request', onRequest)
      await page.setRequestInterception(false)
    }
  })
})
