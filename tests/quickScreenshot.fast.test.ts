import { describe, expect, it } from 'vitest'
import {
  canCarrySettleMarker,
  createQuickScreenshots,
  quickScreenshotEndpoint,
  withSettleMarker,
  type QuickShot,
} from '../server/render/quickScreenshot.ts'

/**
 * A whole-frame screenshot as one request to Cloudflare's screenshot
 * endpoint: what is sent, what counts as a failure (the caller then renders
 * on a session), and what the counters say.
 */

const SHOT: QuickShot = {
  html: '<!doctype html><html><head><title>t</title></head><body>hi</body></html>',
  width: 1280,
  height: 5400,
  scale: 2,
  type: 'jpeg',
}

interface Sent {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

function endpoint(answer: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = []
  const quick = createQuickScreenshots({
    endpoint: 'https://api.cloudflare.com/client/v4/accounts/abc123/browser-run/screenshot',
    token: 'secret',
    maxAtOnce: 2,
    timeoutMs: 1000,
    fetch: (async (url: string, init: RequestInit) => {
      const request = {
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      }
      sent.push(request)
      return answer(request)
    }) as typeof fetch,
  })
  return { quick, sent }
}

const image = (ms = '250.5') =>
  new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg', 'x-browser-ms-used': ms } })

describe('the screenshot endpoint of a remote browser', () => {
  it('is the Cloudflare account of the CDP URL', () => {
    expect(
      quickScreenshotEndpoint(
        'wss://api.cloudflare.com/client/v4/accounts/abc123/browser-run/devtools/browser?keep_alive=60000',
      ),
    ).toBe('https://api.cloudflare.com/client/v4/accounts/abc123/browser-run/screenshot')
  })

  it('is nothing for another provider, no URL or a broken one', () => {
    expect(quickScreenshotEndpoint('wss://chrome.browserless.io?token=x')).toBeNull()
    expect(
      quickScreenshotEndpoint('wss://example.com/client/v4/accounts/abc123/browser-run/devtools/browser'),
    ).toBeNull()
    expect(quickScreenshotEndpoint(undefined)).toBeNull()
    expect(quickScreenshotEndpoint('not a url')).toBeNull()
  })
})

describe('a quick screenshot', () => {
  it('sends the document, the whole viewport and the capture options, and returns the image', async () => {
    const { quick, sent } = endpoint(() => image())
    const result = await quick.capture({ ...SHOT, quality: 80, clip: { x: 0, y: 0, width: 1280, height: 3000 } })
    expect([...result]).toEqual([1, 2, 3])
    const [request] = sent
    expect(request?.url).toBe('https://api.cloudflare.com/client/v4/accounts/abc123/browser-run/screenshot')
    expect(request?.headers.Authorization).toBe('Bearer secret')
    expect(request?.body.viewport).toEqual({ width: 1280, height: 5400, deviceScaleFactor: 2 })
    expect(request?.body.screenshotOptions).toEqual({
      type: 'jpeg',
      quality: 80,
      clip: { x: 0, y: 0, width: 1280, height: 3000 },
    })
    expect(request?.body.waitForSelector).toMatchObject({ selector: 'html[data-doop-render-settled]' })
  })

  it.each([0, 10_000])('allows time for the requested %i ms wait after fonts settle', async (delayMs) => {
    const { quick, sent } = endpoint(() => image())
    await quick.capture({ ...SHOT, delayMs })
    expect(sent[0]?.body.html).toContain(`},${delayMs})`)
    expect(sent[0]?.body.waitForSelector).toMatchObject({ timeout: 8000 + delayMs })
  })

  it('sends no quality for a PNG, which the endpoint refuses', async () => {
    const { quick, sent } = endpoint(() => image())
    await quick.capture({ ...SHOT, type: 'png', quality: 80 })
    expect(sent[0]?.body.screenshotOptions).toEqual({ type: 'png' })
  })

  it('carries a script in its head that marks the document once its fonts have settled', () => {
    const html = withSettleMarker(SHOT.html)
    expect(html).toMatch(/<script>addEventListener\('load'.*data-doop-render-settled.*<\/script><\/head>/s)
    expect(html).toContain('document.fonts.ready')
    expect(html.endsWith('<body>hi</body></html>')).toBe(true)
  })

  it("is not taken of a document whose own policy may block the marker's script", () => {
    expect(canCarrySettleMarker(SHOT.html)).toBe(true)
    expect(
      canCarrySettleMarker(`<head><meta http-equiv="Content-Security-Policy" content="script-src 'none'"></head>`),
    ).toBe(false)
  })

  it('fails on an error answer, with what the endpoint said', async () => {
    const { quick } = endpoint(() => Response.json({ success: false, errors: [{ code: 6002 }] }, { status: 422 }))
    await expect(quick.capture(SHOT)).rejects.toThrow(/answered 422: .*6002/)
  })

  it('fails on a 200 that is not an image, or is empty', async () => {
    const json = endpoint(() => Response.json({ success: true }))
    await expect(json.quick.capture(SHOT)).rejects.toThrow(/answered 200/)
    const empty = endpoint(() => new Response(new Uint8Array(), { headers: { 'content-type': 'image/png' } }))
    await expect(empty.quick.capture(SHOT)).rejects.toThrow(/no image/)
  })

  it('counts what it served, what failed and the browser time billed, failures included', async () => {
    let call = 0
    const { quick } = endpoint(() =>
      ++call === 2 ? new Response('busy', { status: 429, headers: { 'x-browser-ms-used': '100' } }) : image('250.4'),
    )
    await quick.capture(SHOT)
    await quick.capture(SHOT).catch(() => {})
    await quick.capture(SHOT)
    expect(quick.status()).toEqual({ served: 2, failed: 1, inFlight: 0, browserMs: 601 })
  })

  it('has room only below its limit of requests in flight', async () => {
    const release: Array<() => void> = []
    const { quick } = endpoint(() => new Promise<Response>((resolve) => release.push(() => resolve(image()))))
    const first = quick.capture(SHOT)
    expect(quick.hasRoom()).toBe(true)
    const second = quick.capture(SHOT)
    expect(quick.hasRoom()).toBe(false)
    expect(quick.status().inFlight).toBe(2)
    release.forEach((go) => go())
    await Promise.all([first, second])
    expect(quick.hasRoom()).toBe(true)
  })
})
