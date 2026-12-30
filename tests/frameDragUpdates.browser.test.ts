import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest, waitForFrameZoom } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { Canvas, Frame } from '../shared/types'

/* the part of the rulers fixture's harness used here (rulers.browser.test.ts
   declares the whole of it on Window) */
type Harness = {
  seed: (canvas: Canvas) => void
  select: (ids: string[]) => void
  viewport: (viewport: { x: number; y: number; zoom: number }) => void
  updates: () => number
  state: () => { frames: Frame[]; snapGuides: unknown[] }
}

/**
 * Every store update has every subscriber on the canvas (each frame, each
 * Layers row, each menu) check again. One step of a frame drag sets the snap
 * guides and moves every frame of the group, and does it in one update, not
 * one for the guides and one per frame.
 */

const frame = (id: string, x: number, y: number): Frame => ({
  id,
  canvasId: 'c',
  pageId: 'first',
  name: id,
  x,
  y,
  width: 200,
  height: 150,
  html: '<!doctype html><html><body style="margin:0;background:#eee"></body></html>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
})

/* the dragged pair, one above the other, and a neighbour to their right to snap to */
const FRAMES = [frame('a', 50, 50), frame('b', 50, 300), frame('n', 400, 50)]

/* The fixture's stage starts 40px down the page; the camera puts the world
   origin 100px into it, at 100%. */
const STAGE_TOP = 40
const CAMERA = { x: 100, y: 100, zoom: 1 }
const screen = (x: number, y: number): [number, number] => [CAMERA.x + x, STAGE_TOP + CAMERA.y + y]

describe.skipIf(!findBrowserPath())('a frame drag step', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  const state = () => page.evaluate(() => (window as unknown as { rulersHarness: Harness }).rulersHarness.state())
  const updates = () => page.evaluate(() => (window as unknown as { rulersHarness: Harness }).rulersHarness.updates())

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    /* nothing here is saved: the drop's PATCH answers with the frame as sent */
    await page.setRequestInterception(true)
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname
      if (!path.startsWith('/api/')) return void req.continue()
      void req.respond({ status: 200, contentType: 'application/json', body: req.postData() ?? '{}' })
    })
    await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 1 })
    await page.goto(fixtureUrl('rulers.html'))
    await page.waitForFunction(() => !!(window as unknown as { rulersHarness?: unknown }).rulersHarness)
    await page.evaluate(
      (frames) =>
        (window as unknown as { rulersHarness: Harness }).rulersHarness.seed({
          id: 'c',
          name: 'Drag',
          frames,
          pages: [{ id: 'first', name: 'Main' }],
          createdAt: 0,
          updatedAt: 0,
        } as unknown as Canvas),
      FRAMES,
    )
    await page.waitForSelector('[aria-label="Canvas tools"]')
    await page.evaluate((vp) => {
      const rulers = (window as unknown as { rulersHarness: Harness }).rulersHarness
      rulers.viewport(vp)
      rulers.select(['a', 'b'])
    }, CAMERA)
    await pageOpened(page)
    await waitForFrameZoom(page, FRAMES.length)
  })

  const twoFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  /** where each frame is, the neighbour left out */
  const positions = async () =>
    (await state()).frames.filter((f) => f.id === 'a' || f.id === 'b').map((f) => [f.id, f.x, f.y])

  /** presses a's title, which sits just above it, and drags 146px right: its
   *  right edge at 396 is inside the snap distance of the neighbour's left
   *  edge at 400, so the pair sits snapped at x 200 */
  async function dragToSnap() {
    const title = screen(70, 40)
    await page.mouse.move(...title)
    await page.mouse.down()
    await page.mouse.move(title[0] + 146, title[1], { steps: 6 })
    await expect.poll(positions).toEqual([
      ['a', 200, 50],
      ['b', 200, 300],
    ])
    return title
  }

  /** the store updates one more pointer step makes */
  async function updatesOfStep(to: [number, number]) {
    await page.evaluate(twoFrames)
    const before = await updates()
    await page.mouse.move(...to)
    await page.evaluate(twoFrames)
    return (await updates()) - before
  }

  it('moves the whole group and shows its guides in one store update', async () => {
    const title = await dragToSnap()
    expect(await updatesOfStep([title[0] + 147, title[1]])).toBe(1)
    expect(await positions()).toEqual([
      ['a', 200, 50],
      ['b', 200, 300],
    ])
    expect((await state()).snapGuides).not.toHaveLength(0)
    await page.mouse.up()
    await expect.poll(async () => (await state()).snapGuides).toHaveLength(0)
  })

  it('puts the group back and clears its guides when Escape ends the drag', async () => {
    await dragToSnap()
    expect((await state()).snapGuides).not.toHaveLength(0)
    await page.keyboard.press('Escape')
    await expect.poll(positions).toEqual([
      ['a', 50, 50],
      ['b', 50, 300],
    ])
    expect((await state()).snapGuides).toHaveLength(0)
    await page.mouse.up()
  })

  it('leaves a stand-in of each frame where it was while ⌥ is held', async () => {
    await page.keyboard.down('Alt')
    await dragToSnap()
    const standIns = async () =>
      (await state()).frames
        .filter((f) => f.id.startsWith('dup-'))
        .map((f) => [f.x, f.y])
        .sort((p, q) => p[1]! - q[1]!)
    expect(await standIns()).toEqual([
      [50, 50],
      [50, 300],
    ])
    /* let go before the release: a plain move, nothing copied */
    await page.keyboard.up('Alt')
    await expect.poll(standIns).toEqual([])
    await page.mouse.up()
    expect(await positions()).toEqual([
      ['a', 200, 50],
      ['b', 200, 300],
    ])
  })

  it('resizes a frame onto its neighbour and shows the guide in one store update', async () => {
    await page.evaluate(() => (window as unknown as { rulersHarness: Harness }).rulersHarness.select(['a']))
    const grip = await page.waitForSelector('[data-frame-resize-handle="e"]')
    const box = (await grip!.boundingBox())!
    const from: [number, number] = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(...from)
    await page.mouse.down()
    /* the right edge at 396, inside the snap distance of the neighbour at 400 */
    await page.mouse.move(from[0] + 146, from[1], { steps: 6 })
    await expect.poll(async () => (await state()).frames.find((f) => f.id === 'a')?.width).toBe(350)
    expect(await updatesOfStep([from[0] + 147, from[1]])).toBe(1)
    expect((await state()).frames.find((f) => f.id === 'a')?.width).toBe(350)
    expect((await state()).snapGuides).not.toHaveLength(0)
    await page.mouse.up()
    await expect.poll(async () => (await state()).snapGuides).toHaveLength(0)
  })
})
