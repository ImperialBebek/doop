import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { frameBarrier, nextFrames } from './browser'
import type { Frame } from '../shared/types'
import { drag, drawingPage, holdReplies, holdSaves, layerFrame, page, seedFrames, waitForFrames } from './drawingPage'

/* A finished drawing stays on screen from the release until its frame shows it: the save has to be answered and the
   frame's document has to load first, and the shape was gone for both. */

const GRAY = [217, 217, 217]
const WHITE = [255, 255, 255]

describe.skipIf(!findBrowserPath())('a drawing on its way into its frame', { timeout: 30_000 }, () => {
  drawingPage()

  /** the color on screen at a point */
  async function colorAt(x: number, y: number) {
    await nextFrames(page)
    const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 }, type: 'png' })
    return [...(await sharp(png).removeAlpha().raw().toBuffer())]
  }
  const landing = () => page.$$eval('[data-drawing-landing]', (all) => all.length)
  const landed = () => page.waitForFunction(() => !document.querySelector('[data-drawing-landing]'))
  /** whether anything is drawn in a box of bare paper: a pixel that is not the paper's */
  async function inked(clip: { x: number; y: number; width: number; height: number }) {
    const paper = await colorAt(900, 650)
    const png = await page.screenshot({ clip, type: 'png' })
    const { channels } = await sharp(png).stats()
    return channels.slice(0, 3).some(({ min, max }, i) => Math.max(paper[i]! - min, max - paper[i]!) > 5)
  }

  it.each([
    { tool: 'Rectangle', color: GRAY },
    { tool: 'Circle', color: GRAY },
    { tool: 'Frame', color: WHITE },
  ])('keeps a $tool on screen while it is saved and while its frame loads', async ({ tool, color }) => {
    const paper = await colorAt(400, 300)
    expect(paper).not.toEqual(color)
    const answer = holdSaves()
    await holdReplies('doop:frame-ready')
    await page.click(`[aria-label="${tool}"]`)
    await drag([300, 200], [500, 400])
    /* let go, the save not answered */
    expect(await colorAt(400, 300)).toEqual(color)
    answer()
    await waitForFrames(1)
    /* the canvas has the frame, whose document is not in yet */
    expect(await colorAt(400, 300)).toEqual(color)
    expect(await landing()).toBe(1)
    await page.evaluate(() => window.releaseReplies())
    await landed()
    expect(await colorAt(400, 300)).toEqual(color)
  })

  it('keeps typed text and a path on screen until their frames show them', async () => {
    /* over the letters and the line, inside the rings around them */
    const text = { x: 310, y: 210, width: 150, height: 50 }
    const line = { x: 390, y: 540, width: 20, height: 20 }
    expect([await inked(text), await inked(line)]).toEqual([false, false])
    const answer = holdSaves()
    await page.keyboard.press('t')
    await page.mouse.click(300, 200)
    await page.waitForSelector('textarea[data-drawing-input]')
    await page.keyboard.type('HHHHHHHH')
    await page.keyboard.press('Escape')
    expect(await inked(text)).toBe(true)
    await page.keyboard.press('p')
    await page.mouse.click(300, 500)
    await page.waitForSelector('[data-path-anchor="0"]')
    await page.mouse.click(500, 600)
    await page.keyboard.press('Enter')
    expect(await inked(line)).toBe(true)
    expect(await landing()).toBe(2)
    answer()
    await waitForFrames(2)
    await landed()
    expect(await inked(text)).toBe(true)
    expect(await inked(line)).toBe(true)
  })

  it('keeps a shape drawn into a frame on screen until the frame shows it', async () => {
    await seedFrames([layerFrame('<h1>Design</h1>')])
    await frameBarrier(page)
    const answer = holdSaves()
    await page.keyboard.press('r')
    await drag([500, 400], [700, 600])
    expect(await colorAt(600, 500)).toEqual(GRAY)
    answer()
    await page.waitForFunction(() =>
      window.drawingHarness.state().frames[0]?.html.includes('data-doop-drawing="rectangle"'),
    )
    await landed()
    expect(await colorAt(600, 500)).toEqual(GRAY)
  })

  it('leaves the shapes a frame is dragged around in sight', async () => {
    await page.keyboard.press('r')
    await drag([300, 200], [500, 400])
    await waitForFrames(1)
    await landed()
    const answer = holdSaves()
    await page.keyboard.press('f')
    await drag([250, 150], [600, 500])
    expect(await landing()).toBe(1)
    expect(await colorAt(400, 300)).toEqual(GRAY)
    answer()
    await landed()
  })

  it('goes with its page, and at once when the shape is undone before its frame has loaded', async () => {
    const answer = holdSaves()
    await holdReplies('doop:frame-ready')
    await page.keyboard.press('r')
    await drag([300, 200], [500, 400])
    expect(await landing()).toBe(1)
    await page.evaluate(() => window.drawingHarness.page('second'))
    expect(await landing()).toBe(0)
    await page.evaluate(() => window.drawingHarness.page('first'))
    expect(await landing()).toBe(1)
    answer()
    await waitForFrames(1)
    await page.evaluate(() => window.drawingHarness.undo())
    await nextFrames(page)
    expect(await landing()).toBe(0)
  })

  it('goes when the save fails, with the notice', async () => {
    await page.evaluate(() => {
      window.fetch = () => Promise.reject(new TypeError('offline'))
    })
    await page.keyboard.press('r')
    await drag([300, 200], [500, 400])
    await page.waitForFunction(() => window.drawingHarness.state().notice)
    await landed()
    expect(await page.evaluate(() => window.drawingHarness.state().frames)).toEqual([])
  })

  it('waits for a frame that takes longer to load than its runtime is given to answer', async () => {
    await holdReplies('doop:frame-ready')
    await page.keyboard.press('r')
    await drag([300, 200], [500, 400])
    await waitForFrames(1)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(await colorAt(400, 300)).toEqual(GRAY)
    await page.evaluate(() => window.releaseReplies())
    await landed()
    expect(await colorAt(400, 300)).toEqual(GRAY)
  })

  it('goes at once when a shape drawn into a frame still loading is undone', async () => {
    await holdReplies('doop:frame-ready')
    await seedFrames([layerFrame('<h1>Design</h1>')])
    await page.waitForSelector('iframe[title="Layers"]')
    await page.keyboard.press('r')
    await drag([500, 400], [700, 600])
    await page.waitForFunction(() => window.drawingHarness.state().frames[0]!.html.includes('data-doop-drawing'))
    expect(await landing()).toBe(1)
    await page.evaluate(() => window.drawingHarness.undo())
    expect(await page.evaluate(() => window.drawingHarness.state().frames[0]!.html)).not.toContain('data-doop-drawing')
    await nextFrames(page)
    expect(await landing()).toBe(0)
  })

  it('cuts a shape drawn past the edge of its frame off there, as the frame does', async () => {
    await seedFrames([{ ...layerFrame(''), width: 300, height: 200 }])
    await frameBarrier(page)
    const paper = await colorAt(850, 380)
    const answer = holdSaves()
    await page.keyboard.press('r')
    await drag([600, 300], [900, 450])
    expect(await landing()).toBe(1)
    expect(await colorAt(700, 380)).toEqual(GRAY)
    expect(await colorAt(850, 380)).toEqual(paper)
    answer()
    await landed()
    expect(await colorAt(700, 380)).toEqual(GRAY)
    expect(await colorAt(850, 380)).toEqual(paper)
  })

  it('goes along with a frame moved while the shape is saved, and away with one hidden', async () => {
    const frame = { ...layerFrame(''), width: 300, height: 200 }
    await seedFrames([frame])
    await frameBarrier(page)
    const paper = await colorAt(1100, 700)
    const answer = holdSaves()
    await page.keyboard.press('r')
    await drag([300, 300], [500, 450])
    const change = (patch: Partial<Frame>) =>
      page.evaluate((f) => void window.drawingHarness.room(f), { ...frame, updatedAt: 1, ...patch })
    /* 150 to the right, at 200%: what was at 320 is at 620 */
    await change({ x: frame.x + 150 })
    expect(await colorAt(320, 380)).toEqual(paper)
    expect(await colorAt(620, 380)).toEqual(GRAY)
    await change({ hidden: true })
    expect(await landing()).toBe(0)
    answer()
  })

  it('stays behind a frame in front of its own', async () => {
    const frame = { ...layerFrame(''), width: 300, height: 200 }
    const green = '<!doctype html><html><body style="margin:0;background:#00ff00"></body></html>'
    await seedFrames([frame, { ...frame, id: 'front', name: 'Front', x: 170, createdAt: 1, html: green }])
    await frameBarrier(page, 'iframe[title="Front"]')
    const answer = holdSaves()
    await page.keyboard.press('r')
    await drag([250, 300], [600, 450])
    expect(await landing()).toBe(1)
    expect(await colorAt(300, 380)).toEqual(GRAY)
    expect(await colorAt(500, 380)).toEqual([0, 255, 0])
    answer()
    await landed()
    expect(await colorAt(300, 380)).toEqual(GRAY)
    expect(await colorAt(500, 380)).toEqual([0, 255, 0])
  })

  it('is turned with its frame', async () => {
    await seedFrames([{ ...layerFrame(''), width: 300, height: 200, rotation: 90 }])
    await frameBarrier(page)
    const answer = holdSaves()
    await page.keyboard.press('r')
    /* 80 by 40 at (110, 20) in the frame, whose centre is (480, 360) on screen: turned, it is at (560, 280) */
    await drag([400, 200], [560, 280])
    expect(await landing()).toBe(1)
    expect(await colorAt(420, 220)).toEqual(WHITE)
    expect(await colorAt(600, 360)).toEqual(GRAY)
    answer()
    await landed()
    expect(await colorAt(420, 220)).toEqual(WHITE)
    expect(await colorAt(600, 360)).toEqual(GRAY)
  })
})
