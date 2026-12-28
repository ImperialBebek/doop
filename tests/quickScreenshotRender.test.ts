import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * `renderFrame` with RENDER_QUICK_SCREENSHOTS: a whole-frame render is one
 * request to the provider's screenshot endpoint, and whatever the endpoint
 * cannot do, or fails at, is rendered on a browser session as before.
 */

const connect = vi.hoisted(() => vi.fn())
vi.mock('puppeteer-core', () => ({ default: { connect } }))

const frame = (html: string): Frame =>
  ({ id: 'quick-frame', canvasId: 'quick-canvas', name: 'Quick', x: 0, y: 0, width: 400, height: 300, html }) as Frame

/* screenshot.ts reads its settings once, at import */
async function renderer(settings: Record<string, string>) {
  for (const [name, value] of Object.entries(settings)) stubEnv(name, value)
  vi.resetModules()
  const { store } = await import('../server/canvas/store.ts')
  store.init([{ id: 'quick-canvas', name: 'Quick', createdAt: 0, updatedAt: 0, frames: [] }])
  return import('../server/render/screenshot.ts')
}

const CLOUDFLARE = {
  REMOTE_BROWSER_URL: 'wss://api.cloudflare.com/client/v4/accounts/abc123/browser-run/devtools/browser',
  REMOTE_BROWSER_TOKEN: 'secret',
  REMOTE_BROWSER_ISOLATED: '1',
  BETTER_AUTH_URL: 'https://doop.example',
}

const image = () => new Response(new Uint8Array([7, 7]), { headers: { 'content-type': 'image/png' } })

function stubFetch(answer: () => Response) {
  const calls: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(init.body as string) as Record<string, unknown>)
    return answer()
  })
  return calls
}

describe('renderFrame over the screenshot endpoint', () => {
  afterEach(() => {
    unstubAllEnvs()
    vi.unstubAllGlobals()
    connect.mockReset()
  })

  it('takes a whole frame as one request, with no browser session', async () => {
    const calls = stubFetch(image)
    const { renderFrame, rendererStatus } = await renderer({ ...CLOUDFLARE, RENDER_QUICK_SCREENSHOTS: '1' })
    const result = await renderFrame(frame('<p>hello</p>'), 2)
    expect([...result]).toEqual([7, 7])
    expect(connect).not.toHaveBeenCalled()
    expect(calls[0]?.viewport).toEqual({ width: 400, height: 300, deviceScaleFactor: 2 })
    expect(calls[0]?.html).toContain('<base href="https://doop.example/">')
    expect(calls[0]?.html).toContain('<p>hello</p>')
    expect(calls[0]?.html).not.toContain('document.getAnimations')
    expect(rendererStatus().quick).toMatchObject({ served: 1, failed: 0 })
    await renderFrame(frame('<p>hello</p>'), 1, { finishAnimations: true, maxHeight: 100 })
    expect(calls[1]?.html).toContain('document.getAnimations')
    expect(calls[1]?.screenshotOptions).toMatchObject({ captureBeyondViewport: false, clip: { height: 100 } })
  })

  it('renders on a session when the endpoint fails', async () => {
    const calls = stubFetch(() => new Response('no', { status: 500 }))
    connect.mockRejectedValue(new Error('no session in this test'))
    const { renderFrame, rendererStatus } = await renderer({ ...CLOUDFLARE, RENDER_QUICK_SCREENSHOTS: '1' })
    await expect(renderFrame(frame('<p>hello</p>'))).rejects.toThrow()
    expect(calls).toHaveLength(1)
    expect(connect).toHaveBeenCalled()
    expect(rendererStatus().quick).toMatchObject({ served: 0, failed: 1 })
  })

  it('keeps a layer export on a session: its box is measured in the page', async () => {
    const calls = stubFetch(image)
    connect.mockRejectedValue(new Error('no session in this test'))
    const { renderFrame } = await renderer({ ...CLOUDFLARE, RENDER_QUICK_SCREENSHOTS: '1' })
    await expect(renderFrame(frame('<p id="a">hello</p>'), 1, { layer: '#a' })).rejects.toThrow()
    expect(calls).toHaveLength(0)
    expect(connect).toHaveBeenCalled()
  })

  it('is off without the setting, and for a provider other than Cloudflare', async () => {
    const calls = stubFetch(image)
    connect.mockRejectedValue(new Error('no session in this test'))
    const off = await renderer(CLOUDFLARE)
    await expect(off.renderFrame(frame('<p>hello</p>'))).rejects.toThrow()
    expect(off.rendererStatus().quick).toBeUndefined()
    const other = await renderer({
      ...CLOUDFLARE,
      REMOTE_BROWSER_URL: 'wss://chrome.example/devtools',
      RENDER_QUICK_SCREENSHOTS: '1',
    })
    await expect(other.renderFrame(frame('<p>hello</p>'))).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})
