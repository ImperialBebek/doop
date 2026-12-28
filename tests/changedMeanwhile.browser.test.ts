import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import type { Frame } from '../shared/types'
import { frameBarrier } from './browser'
import { drawingPage, holdReplies, holdSaves, layerFrame, page, saved, seedFrames, visibleDrawing } from './drawingPage'

/* Somebody works in a frame that others change: an agent whose rewrite the server plays back a chunk at a time, or
   another person. The test plays the room. */

const shape = (id: string) =>
  `<div id="${id}" class="shape" style="position:absolute;left:40px;top:40px;width:80px;height:60px;background:coral"></div>`
/** the frame with these shapes, and as many paragraphs as the agent has written */
const design = (shapes: string, written = 0) => layerFrame(shapes + '<p>Written</p>'.repeat(written))

describe.skipIf(!findBrowserPath())('a pick in a frame that others change', { timeout: 30_000 }, () => {
  drawingPage()

  const state = () => page.evaluate(() => window.drawingHarness.state())
  const picked = async () => (await state()).selectedElement?.selector ?? null
  const stream = (active: boolean) => page.evaluate((active) => window.drawingHarness.stream('layers', active), active)
  const room = (frame: Frame) => page.evaluate((frame) => void window.drawingHarness.room(frame), frame)

  /** ⌘D, just as the canvas hears that the frame shows the agent's second chunk. A stream's documents go out spaced, so
   *  the frame gets the copy only a little later. */
  async function duplicate() {
    await page.evaluate(
      async (chunk) => {
        await window.drawingHarness.room(chunk)
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true }))
      },
      design(shape('shape'), 2),
    )
    await expect.poll(() => saved[0]!.html).toContain('id="shape-copy"')
  }
  /** The server ends the playback for a person's save, and sends everybody the frame as they saved it. */
  async function takeOver() {
    await stream(false)
    await room(saved[0]!)
  }

  /** The frame on the canvas; what it returns waits until it shows this many shapes and written paragraphs. */
  async function openFrame() {
    await seedFrames([design(shape('shape'))])
    const iframe = (await (await page.waitForSelector('iframe[title="Layers"]'))!.contentFrame())!
    async function shows(shapes: number, written: number) {
      await iframe.waitForFunction(
        (shapes, written) =>
          document.querySelectorAll('.shape').length === shapes && document.querySelectorAll('p').length === written,
        {},
        shapes,
        written,
      )
      /* and until what was asked about that document is answered */
      await frameBarrier(page)
    }
    await shows(1, 0)
    return shows
  }

  /** And an agent writing into it, with the shape picked. */
  async function openStream() {
    const shows = await openFrame()
    await stream(true)
    await room(design(shape('shape'), 1))
    await shows(1, 1)
    await page.evaluate(() => window.drawingHarness.pick({ frameId: 'layers', selector: '#shape' }))
    return shows
  }

  it('is the copy ⌘D made while an agent writes, so that ⌫ takes that and not the frame', async () => {
    const shows = await openStream()
    await duplicate()
    await shows(2, 2)
    await takeOver()
    await page.evaluate(() => window.drawingHarness.deleteSelection())
    await shows(1, 2)
    expect(saved.map(({ id }) => id)).toEqual(['layers'])
    expect(saved[0]!.html).toContain('id="shape"')
  })

  it('stays on that copy through a chunk the server sent before it had it', async () => {
    const shows = await openStream()
    const answerSaves = holdSaves()
    await duplicate()
    await shows(2, 2)
    await room(design(shape('shape'), 3))
    await shows(1, 3)
    await takeOver()
    answerSaves()
    await shows(2, 2)
    await page.evaluate(() => window.drawingHarness.deleteSelection())
    await shows(1, 2)
    expect(saved.map(({ id }) => id)).toEqual(['layers'])
    expect(saved[0]!.html).toContain('id="shape"')
  })

  it('is a layer the next chunk has just brought, though the frame does not show it yet', async () => {
    const shows = await openStream()
    await page.evaluate(
      async (chunk, next) => {
        const { room, pick } = window.drawingHarness
        await room(chunk)
        void room(next)
        pick({ frameId: 'layers', selector: '#late' })
      },
      design(shape('shape'), 2),
      design(shape('shape') + shape('late'), 2),
    )
    await shows(2, 2)
    expect(await picked()).toBe('#late')
  })

  it('is grouped by ⌘G when the next chunk comes right after the frame has said where the layer is', async () => {
    await openStream()
    await holdReplies('doop:inspect-result')
    await page.evaluate(() => {
      window.drawingHarness.pick({ frameId: 'layers', selector: 'body:nth-of-type(1) > p:nth-of-type(1)' })
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', metaKey: true, bubbles: true }))
    })
    await page.waitForFunction(() => !!window.heldReplies?.events.length)
    await frameBarrier(page)
    await page.evaluate(
      async (next) => {
        window.releaseReplies()
        /* the canvas acts on the answer first */
        await new Promise((resolve) => setTimeout(resolve))
        void window.drawingHarness.room(next)
      },
      design(shape('shape'), 2),
    )
    await expect.poll(() => saved[0]!.html).toContain('<div data-doop-name="Group"><p>Written</p></div>')
    expect((await state()).notice).toBeNull()
  })

  it('goes without a word when somebody removes the element as it is clicked', async () => {
    const shows = await openFrame()
    const { x, y } = await visibleDrawing('Layers', '#shape')
    await holdReplies('doop:locate-result')
    await page.mouse.click(x + 20, y + 20)
    await expect.poll(picked).not.toBeNull()
    await room(design(''))
    await shows(0, 0)
    await page.evaluate(() => window.releaseReplies())
    await expect.poll(picked).toBeNull()
    expect((await state()).notice).toBeNull()
  })
})
