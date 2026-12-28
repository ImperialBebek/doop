import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import type { Frame } from '../shared/types'

declare global {
  interface Window {
    localEditRenders: number
  }
}

describe.skipIf(!findBrowserPath())('local frame edits', () => {
  const pages = pagePerTest()
  let page: Page
  let saved: Frame
  let refuseSave = false
  beforeEach(async () => {
    refuseSave = false
    page = await pages.open()
    await page.setViewport({ width: 1000, height: 900 })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/frames/f' && request.method() === 'PATCH') {
        if (refuseSave) {
          await request.respond({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Frame changed elsewhere' }),
          })
          return
        }
        saved = { ...saved, ...JSON.parse(request.postData()!) }
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.elementPanelHarness)
  }, 60_000)

  async function seedFrame() {
    saved = {
      id: 'f',
      canvasId: 'c',
      name: 'Local edits',
      x: 0,
      y: 0,
      width: 600,
      height: 400,
      createdAt: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
      html: '<!doctype html><html><body><div id="target" style="width:100px;height:50px">Edit me</div></body></html>',
    }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    const frame = (await (await page.waitForSelector('iframe'))!.contentFrame())!
    await frame.waitForSelector('#target')
    return frame
  }

  it('surfaces a rejected edit and keeps the local change available', async () => {
    const frame = await seedFrame()
    refuseSave = true
    await page.evaluate(() => window.elementPanelHarness.geometry('#target', { kind: 'rotate', value: 20 }))
    await page.waitForFunction(() => window.commentPositionStore.getState().notice?.text === 'Frame changed elsewhere')
    expect(await frame.$eval('#target', (el) => (el as HTMLElement).style.rotate)).toBe('20deg')
    expect(saved.html).not.toContain('rotate: 20deg')
  })

  it('keeps the same document and saves edits after zoom and a remote update', async () => {
    const frame = await seedFrame()
    const original = await frame.evaluateHandle(() => document)
    await page.evaluate(() => {
      window.elementPanelHarness.selectFrame()
      window.elementPanelHarness.setZoom(2.5)
    })
    await page.waitForSelector('[data-frame-size]')
    saved = { ...saved, name: 'Renamed', html: saved.html.replace('Edit me', 'Remote text') }
    await page.evaluate((next) => window.elementPanelHarness.remote(next), saved)
    await frame.waitForFunction(() => document.querySelector('#target')?.textContent === 'Remote text')
    expect(await frame.evaluate((initial) => document === initial, original)).toBe(true)

    // The original runtime port still has to deliver the edit back to the canvas.
    await page.evaluate(() => window.elementPanelHarness.geometry('#target', { kind: 'rotate', value: 20 }))
    await expect.poll(() => saved.html).toContain('rotate: 20deg')
    expect(saved.html).toContain('Remote text')
  })

  it('does not replay locally saved HTML, but still renders undo', async () => {
    const frame = await seedFrame()
    await page.evaluate(() => window.elementPanelHarness.select('#target'))
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[aria-label="Width"]')?.value === '100')
    await frame.evaluate(() => {
      window.localEditRenders = 0
      window.addEventListener('message', (event) => {
        if (event.data?.type === 'doop:html') window.localEditRenders++
      })
    })
    await page.click('[aria-label="Width"]', { count: 3 })
    await page.keyboard.type('120')
    await page.keyboard.press('Enter')
    await expect.poll(() => saved.html).toContain('width: 120px')
    // Let the 150ms HTML throttle settle: the existing live document stays put.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await frame.evaluate(() => window.localEditRenders)).toBe(0)
    await page.evaluate(() => window.elementPanelHarness.undo())
    await frame.waitForFunction(() => (document.querySelector('#target') as HTMLElement).style.width === '100px')
    expect(await frame.evaluate(() => window.localEditRenders)).toBeGreaterThan(0)
  }, 15_000)
})
