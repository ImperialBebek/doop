import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, waitForFrameZoom } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

function captureFrameUpdates(page: Page) {
  const updates: { path: string; patch: Partial<Frame> }[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'PATCH' && path.startsWith('/api/frames/'))
      updates.push({ path, patch: JSON.parse(request.postData()!) })
  })
  return updates
}

/** Open the canvas and wait until its frames are sharp: a press made while they are being sharpened can miss them. */
async function openSharp(page: Page, frames: Frame[], canvas?: Partial<Canvas>) {
  await openCanvasPage(page, frames, '', canvas)
  await waitForFrameZoom(page, frames.length)
}

describe.skipIf(!findBrowserPath())('Design panel drafts', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1600, height: 900 })
  })

  it.each(['canvas', 'Layers'])('saves the draft to the original element when picking from %s', async (route) => {
    const board = canvasFrame({ id: 'f', name: 'Board', x: 0, y: 0, width: 320, height: 240 })
    board.html =
      '<body><div id="a" style="height:60px;background:red">A</div><div id="b" style="height:80px;background:blue">B</div></body>'
    await openSharp(page, [board])
    await page.click('[data-row-key="f"]')
    await page.click('[data-row-key="f|#a"]')
    const fill = 'input[aria-label="Fill color"]'
    await page.waitForSelector(fill)
    const updates = captureFrameUpdates(page)
    await page.click(fill, { count: 3 })
    await page.keyboard.sendCharacter('FFFF00')

    if (route === 'canvas') {
      const frame = (await (await page.waitForSelector('iframe[title="Board"]'))!.contentFrame())!
      await frame.click('#b')
    } else {
      await page.click('[data-row-key="f|#b"]')
    }
    await page.waitForFunction(
      (field) => document.querySelector<HTMLInputElement>(field)?.value === '#0000ff',
      {},
      fill,
    )
    await expect.poll(() => updates).toMatchObject([{ path: '/api/frames/f', patch: { html: expect.any(String) } }])
    const colors = await page.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html, 'text/html')
      return ['#a', '#b'].map((selector) => doc.querySelector<HTMLElement>(selector)!.style.backgroundColor)
    }, updates[0]!.patch.html!)
    expect(colors).toEqual(['rgb(255, 255, 0)', 'blue'])
  })

  it('commits a width before a middle-button pan and returns shortcuts to the canvas', async () => {
    await openSharp(page, [canvasFrame({ id: 'one', name: 'One', x: 0, y: 0, width: 200, height: 120 })])
    await page.locator('[data-frame-title]').click()
    const width = 'input[aria-label="Width"]'
    await page.waitForSelector(width)
    const updates = captureFrameUpdates(page)
    await page.click(width, { count: 3 })
    await page.keyboard.sendCharacter('220')
    const bottom = await page.$eval('[data-frame-surface]', (el) => el.getBoundingClientRect().bottom)
    await page.mouse.move(800, bottom + 50)
    await page.mouse.down({ button: 'middle' })
    await page.mouse.move(870, bottom + 50, { steps: 4 })
    await page.mouse.up({ button: 'middle' })
    await page.keyboard.press('r')
    expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('rectangle')
    await expect.poll(() => updates).toMatchObject([{ path: '/api/frames/one', patch: { width: 220 } }])
  })

  it('keeps the inspector open and saves the width to the original frame when switching frames', async () => {
    const one = canvasFrame({ id: 'one', name: 'One', x: 0, y: 40, width: 200, height: 120 })
    const two = canvasFrame({ id: 'two', name: 'Two', x: 280, y: 40, width: 240, height: 120 })
    await openSharp(page, [one, two])
    const title = (name: string) => `div:has(iframe[title="${name}"]) > [data-frame-title]`
    await page.click(title('One'))
    const width = 'input[aria-label="Width"]'
    const inspector = await page.waitForSelector(`[data-slot="panel"]:has(${width})`)
    const updates = captureFrameUpdates(page)
    await page.click(width, { count: 3 })
    await page.keyboard.sendCharacter('220')

    await page.click(title('Two'))
    await page.waitForFunction((field) => document.querySelector<HTMLInputElement>(field)?.value === '240', {}, width)
    expect(await inspector!.evaluate((panel) => panel.isConnected)).toBe(true)
    await expect.poll(() => updates).toMatchObject([{ path: '/api/frames/one', patch: { width: 220 } }])

    await page.click('[data-row-key="one"]')
    await page.waitForFunction((field) => document.querySelector<HTMLInputElement>(field)?.value === '220', {}, width)
    expect(await inspector!.evaluate((panel) => panel.isConnected)).toBe(true)
  })

  it.each(['title', 'surface'])(
    'saves a layer rename to the original frame when pressing another frame %s',
    async (where) => {
      const one = canvasFrame({ id: 'one', name: 'One', x: 0, y: 40, width: 200, height: 120 })
      const two = canvasFrame({ id: 'two', name: 'Two', x: 280, y: 40, width: 240, height: 120 })
      await openSharp(page, [one, two])
      await page.click('[data-row-key="one"]', { count: 2 })
      const rename = '[role="tree"] input'
      await page.waitForSelector(rename)
      const updates = captureFrameUpdates(page)
      await page.keyboard.sendCharacter('Renamed')

      if (where === 'title') await page.click('div:has(iframe[title="Two"]) > [data-frame-title]')
      else {
        const box = (await (await page.waitForSelector('iframe[title="Two"]'))!.boundingBox())!
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      }
      await page.waitForSelector(rename, { hidden: true })
      await expect.poll(() => updates).toMatchObject([{ path: '/api/frames/one', patch: { name: 'Renamed' } }])
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
    },
  )

  it('saves the page background when a frame title closes the Page panel', async () => {
    const frame = canvasFrame({ id: 'f', name: 'Board', x: 0, y: 40, width: 200, height: 120 })
    await openSharp(page, [frame], { pages: [{ id: 'home', name: 'Home' }] })
    await page.click('[aria-label="Page settings"]')
    const background = 'input[aria-label="Background"]'
    await page.waitForSelector(background)
    await page.click(background, { count: 3 })
    await page.keyboard.sendCharacter('112233')
    const colors: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/canvases/c/pages/home/background')
        colors.push(JSON.parse(request.postData()!).color)
    })

    await page.click('[data-frame-title]')
    await page.waitForSelector('input[aria-label="Width"]')
    await expect.poll(() => colors).toEqual(['#112233'])
  })

  it('previews the page background while dragging and saves once on release', async () => {
    await openCanvasPage(page, [], '', { pages: [{ id: 'home', name: 'Home', background: '#112233' }] })
    await page.click('[aria-label="Page settings"]')
    await page.click('[aria-label="Pick background"]')
    const area = (await (await page.waitForSelector('.react-colorful__saturation'))!.boundingBox())!
    const colors: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/canvases/c/pages/home/background')
        colors.push(JSON.parse(request.postData()!).color)
    })

    const paper = () => page.$eval('.stage', (stage) => getComputedStyle(stage).backgroundColor)
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2)
    await page.mouse.down()
    await expect.poll(paper).not.toBe('rgb(17, 34, 51)')
    await page.mouse.move(area.x - 1, area.y - 1, { steps: 4 })
    await expect.poll(paper).toBe('rgb(255, 255, 255)')
    await page.mouse.move(area.x, area.y + area.height + 1, { steps: 4 })
    await expect.poll(paper).toBe('rgb(0, 0, 0)')
    expect(colors).toEqual([])
    await page.mouse.up()
    await expect.poll(() => colors).toEqual(['#000000'])
    await page.keyboard.press('Escape')
    await page.waitForSelector('.react-colorful', { hidden: true })

    await page.keyboard.down('Meta')
    await page.keyboard.press('z')
    await page.keyboard.up('Meta')
    await expect.poll(paper).toBe('rgb(17, 34, 51)')
    await expect.poll(() => colors).toEqual(['#000000', '#112233'])
  })
})
