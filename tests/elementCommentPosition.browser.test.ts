import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, frameBarrier, pagePerTest } from './browser'
import type { ElementComment, Frame } from '../shared/types'

declare global {
  interface Window {
    commentPositionStore: typeof import('../src/lib/store').useStore
    /** in the frame: how often it was asked where an element is */
    asked: number
  }
}

const html = (left: number) =>
  `<body style="margin:0"><div data-doop-id="aaaaaa" style="position:absolute;left:${left}px;top:50px;width:200px;height:100px;background:#ddd">Target</div></body>`
const frame: Frame = {
  id: 'f',
  canvasId: 'c',
  name: 'Comments',
  x: 40,
  y: 60,
  width: 600,
  height: 500,
  html: html(100),
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}
const comment: ElementComment = {
  id: 'comment',
  canvasId: 'c',
  frameId: 'f',
  elementId: 'aaaaaa',
  snippet: '',
  text: 'Here',
  from: 'Tester',
  at: 0,
  x: 145,
  y: 87,
  elementOrigin: { x: 100, y: 50 },
}

describe.skipIf(!findBrowserPath())('element comment pin placement', () => {
  const pages = pagePerTest()
  let page: Page
  const errors: string[] = []

  beforeEach(async () => {
    page = await pages.open()
    page.on('pageerror', (error) => errors.push(String(error)))
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.commentPositionStore)
    await page.evaluate(
      ({ frame, comment }) => {
        const useStore = window.commentPositionStore
        useStore.getState().setCanvas({ id: 'c', name: 'Comments', frames: [frame], createdAt: 0, updatedAt: 0 })
        useStore.setState({ comments: [comment] })
      },
      { frame, comment },
    )
    await page.waitForSelector('[aria-label="Tester: Here"]')
  }, 60_000)

  afterAll(() => {
    expect(errors).toEqual([])
  })

  const position = () =>
    page.$eval('[data-comment-pin]:has(> [aria-label="Tester: Here"])', (el) => {
      const style = (el as HTMLElement).style
      return { x: parseFloat(style.left), y: parseFloat(style.top) }
    })

  it('renders the saved point, follows frame movement, and falls back when the element moves', async () => {
    expect(await position()).toEqual({ x: 145, y: 87 })
    await page.evaluate(
      (frame) => {
        const useStore = window.commentPositionStore
        useStore.getState().setCanvas({ ...useStore.getState().canvas!, frames: [frame] })
      },
      { ...frame, x: 80, y: 90 },
    )
    expect(await position()).toEqual({ x: 145, y: 87 })
    await page.evaluate(
      (frame) => {
        const useStore = window.commentPositionStore
        useStore.getState().setCanvas({ ...useStore.getState().canvas!, frames: [frame] })
      },
      { ...frame, html: html(110), updatedAt: 1 },
    )
    await expect.poll(position).toEqual({ x: 110, y: 50 })
  })

  it('keeps its pin, at the point clicked, when a script draws the element again without its id', async () => {
    const show = (html: string, updatedAt: number) =>
      page.evaluate(
        (frame) => {
          const useStore = window.commentPositionStore
          useStore.getState().setCanvas({ ...useStore.getState().canvas!, frames: [frame] })
        },
        { ...frame, html, updatedAt },
      )
    await show(html(110), 1)
    await expect.poll(position).toEqual({ x: 110, y: 50 })
    const redraw = `<script>document.querySelector('div').outerHTML = '<div id="redrawn">Target</div>'</script>`
    await show(html(110).replace('</body>', `${redraw}</body>`), 2)
    const design = await (await page.$('iframe'))!.contentFrame()
    await design.waitForSelector('#redrawn')
    await expect.poll(position).toEqual({ x: 145, y: 87 })
  })

  /** the element below images that are still to load: the frame's document */
  async function belowImages(count: number) {
    const images = '<img style="display:block">'.repeat(count)
    const target = '<div data-doop-id="aaaaaa" style="width:200px;height:100px">Target</div>'
    await page.evaluate(
      (frame) => {
        const useStore = window.commentPositionStore
        useStore.getState().setCanvas({ ...useStore.getState().canvas!, frames: [frame] })
      },
      { ...frame, html: `<body style="margin:0">${images}${target}</body>`, updatedAt: 1 },
    )
    const design = await (await page.$('iframe'))!.contentFrame()
    await design.waitForSelector('img')
    await frameBarrier(page)
    return design
  }

  it('follows its element when images load, asked about once for those that load together', async () => {
    const design = await belowImages(20)
    await design.evaluate(() => {
      window.asked = 0
      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'doop:locate') window.asked++
      })
      /* the images take their place, and all of them say so */
      for (const image of document.images) {
        image.style.height = '10px'
        image.dispatchEvent(new Event('load'))
      }
    })
    await expect.poll(position).toEqual({ x: 0, y: 200 })
    await frameBarrier(page)
    expect(await design.evaluate(() => window.asked)).toBe(1)
  })

  it('follows its element while images keep loading', async () => {
    const design = await belowImages(1)
    await design.evaluate(() => {
      const image = document.images[0]!
      image.style.height = '10px'
      setInterval(() => image.dispatchEvent(new Event('load')), 20)
    })
    await expect.poll(position).toEqual({ x: 0, y: 10 })
  })

  it('keeps the comment being written on a part of a component that somebody else moves', async () => {
    const show = (added: string, updatedAt: number) =>
      page.evaluate(
        (frame) => {
          const useStore = window.commentPositionStore
          useStore.getState().setCanvas({ ...useStore.getState().canvas!, frames: [frame] })
          useStore.getState().select('f')
        },
        {
          ...frame,
          html: `<body style="margin:0"><section data-doop-instance="card" data-doop-id="use001" data-doop-rev="1">${added}<p data-doop-part="label" style="margin:0;height:100px">Buy</p></section></body>`,
          updatedAt,
        },
      )
    const picked = () => page.evaluate(() => window.commentPositionStore.getState().selectedElement?.selector)
    await show('', 1)
    const design = await (await page.$('iframe'))!.contentFrame()
    await design.waitForSelector('p')
    await frameBarrier(page)
    await page.evaluate(() => window.commentPositionStore.getState().setTool('comment'))
    const box = (await (await page.$('iframe'))!.boundingBox())!
    await page.mouse.click(box.x + 20, box.y + 50)
    const field = '[placeholder="Leave a comment on this element…"]'
    await page.waitForSelector(field)
    expect(await picked()).toMatch(/> p:nth-of-type\(1\)$/)
    await page.type(field, 'Shorter')
    await show('<p data-doop-part="badge" style="margin:0;height:40px">New</p>', 2)
    await design.waitForFunction(() => document.querySelectorAll('p').length === 2)
    await frameBarrier(page)
    expect(await picked()).toMatch(/> p:nth-of-type\(2\)$/)
    expect(await page.$eval(field, (el) => (el as HTMLTextAreaElement).value)).toBe('Shorter')
  })
})
