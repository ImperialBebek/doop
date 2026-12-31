import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'

describe.skipIf(!findBrowserPath())('design sync', () => {
  const pages = pagePerTest()

  async function openSync() {
    const page = await pages.open()
    await page.goto(fixtureUrl('syncCss.html'))
    await page.waitForFunction(() => 'doopSync' in window)
    const capture = async () => {
      const upload = page.waitForRequest((request) => request.url().includes('/ingest/') && request.method() === 'POST')
      await page.evaluate(() => (window as typeof window & { doopSync: { capture(): void } }).doopSync.capture())
      return JSON.parse((await upload).postData()!) as {
        html: string
        page: string
        edges: { from: string; to: string }[]
      }
    }
    return { page, capture }
  }

  it('records pushed and replaced routes without losing the browser history state', async () => {
    const { page, capture } = await openSync()
    const state = await page.evaluate(() => {
      history.pushState({ step: 1 }, '', '/settings')
      history.replaceState({ step: 2 }, '', '/billing')
      return history.state as { step: number }
    })
    expect(state).toEqual({ step: 2 })
    expect(await capture()).toMatchObject({
      page: '/billing',
      edges: [
        { from: new URL(fixtureUrl('syncCss.html')).pathname, to: '/settings' },
        { from: '/settings', to: '/billing' },
      ],
    })
  })

  it('resolves url()s against their stylesheet, so its fonts are inlined', async () => {
    const { capture } = await openSync()
    const { html } = await capture()
    expect(html).toContain('url("data:font/woff2;base64,')
    expect(html).not.toContain('nunito-sans-bold-italic.woff2')
    expect(html).toContain(`url("${fixtureUrl('raster/blue.svg')}")`)
    expect(html).toContain(`url("${fixtureUrl('raster/banner%20(1).svg')}")`)
    expect(html).toContain('content: "url(icon.svg)"')
    expect(html).toContain(`url("${fixtureUrl('raster/bare.svg')}")`)
    expect(html).toContain(`url("${fixtureUrl('raster/single.svg')}")`)
    expect(html).toContain(`url("${fixtureUrl('raster/upper.svg')}")`)
    expect(html).toContain('url(""), url("data:image/svg+xml,%3Csvg%2F%3E")')
    expect(html).toContain('url("#probe-mask")')
    expect(html).toContain(`url("${fixtureUrl('raster/q.svg')}?a\\\\b")`)
    expect(html).toContain('url("../inline.svg")')
  })
})
