import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { frameBarrier, nextFrames, pagePerTest, waitForFrameZoom } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

/* What the canvas editor draws again while the camera, a drag or another frame changes the store many
   times a second (.context/CODESTYLE.md#react-and-the-store). Each block counts the renders of the
   components it names during one gesture, on a page of its own. */
describe.skipIf(!findBrowserPath())('render counts in the canvas editor', () => {
  const pages = pagePerTest()

  it('keeps stationary section labels out of a resize', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 940 })
    await countRenders(page, {
      parent: '[data-section-controls]:has([data-section-title="flow"])',
      child: '[data-section-controls]:has([data-section-title="entry"])',
    })
    const sections = [
      { id: 'entry', name: 'Sign in', x: -20, y: -60, width: 200, height: 320 },
      { id: 'flow', name: 'Flow', x: -40, y: -100, width: 420, height: 400 },
    ]
    const frames = ['Email', 'Verification', 'Welcome'].map((name, i) =>
      canvasFrame({ id: name, name, x: i * 200, y: 0, width: 160, height: 240 }),
    )
    await openCanvasPage(page, frames, '', { pages: [{ id: 'p', name: 'App', sections }] })
    await waitForFrameZoom(page, frames.length)
    await page.click('[data-section-title="flow"]')
    const handle = await page.waitForSelector('[data-section] [data-frame-resize-handle="se"]')
    const { x, y } = (await handle!.boundingBox())!
    await page.mouse.move(x + 7, y + 7)
    await page.mouse.down()
    expect(await renderCount(page, 'child')).toBeGreaterThan(0)
    await resetRenderCounts(page)
    await page.mouse.move(x - 180, y + 7, { steps: 4 })
    await expect.poll(() => renderCount(page, 'parent')).toBeGreaterThan(0)
    expect(await renderCount(page, 'child')).toBe(0)
    await page.mouse.up()
  })

  it('isolates the hover highlight and zoom percentage from the floating controls', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1400, height: 900 })
    const board = canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 1600, height: 1000 })
    await openCanvasPage(page, [{ ...board, html: '<body style="margin:0"><main style="height:100vh">Studio</main>' }])
    await frameBarrier(page, '.world iframe')
    // A render count cannot see Chromium losing tiles shared with the floating controls.
    const client = await page.createCDPSession()
    let painted: number[] = []
    client.on('LayerTree.layerTreeDidChange', ({ layers }) => {
      painted = (layers ?? []).flatMap((layer) =>
        layer.drawsContent && layer.backendNodeId ? [layer.backendNodeId] : [],
      )
    })
    await client.send('LayerTree.enable')
    await page.mouse.move(700, 450)
    const outline = (await page.waitForSelector('[data-hover-outline]'))!
    const wash = (await page.waitForSelector('[data-hover-wash]'))!
    const label = (await page.$('[aria-label="Zoom level"] span'))!
    const before = await label.evaluate((el) => el.textContent)

    const separate = [await outline.backendNodeId(), await wash.backendNodeId(), await label.backendNodeId()]
    await expect.poll(() => painted).toEqual(expect.arrayContaining(separate))
    await client.detach()

    // Check the first zoom frame so a highlight hidden only during the gesture would fail.
    const during = await page.evaluate(
      async (outline, wash) => {
        const wheel = new WheelEvent('wheel', { ctrlKey: true, deltaY: -35, clientX: 700, clientY: 450 })
        document.querySelector('.stage')!.dispatchEvent(wheel)
        await new Promise(requestAnimationFrame)
        return outline.checkVisibility() && wash.checkVisibility()
      },
      outline,
      wash,
    )
    expect(during).toBe(true)
    expect(await label.evaluate((el) => el.textContent)).not.toBe(before)
  })

  /* a store read that returns a new empty list on a canvas without tokens
     (`?? []`) is a change on every store update, a camera step among them:
     the Tokens tab stays still while the camera moves */
  describe('the Tokens tab on a pan', () => {
    let page: Page
    beforeEach(async () => {
      page = await pages.open()
      page.setDefaultTimeout(10_000)
      await page.setViewport({ width: 1400, height: 900 })
      await countRenders(page, { TokensSection: '[role="radiogroup"][aria-label="Theme"]' })
      await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 800, height: 600 })])
      await page.click('[role="tab"][title="Tokens"]')
      await page.waitForSelector('[role="radiogroup"][aria-label="Theme"]')
    })

    it('renders no Tokens tab on a pan over a canvas without tokens', async () => {
      const at = await page.$eval('.stage', (el) => {
        const b = el.getBoundingClientRect()
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
      })
      await page.mouse.move(at.x, at.y)
      await nextFrames(page)
      await resetRenderCounts(page)
      const before = await page.$eval('.world', (el) => getComputedStyle(el).transform)
      for (let step = 0; step < 5; step++) {
        await page.mouse.wheel({ deltaX: 60, deltaY: 60 })
        await nextFrames(page)
      }
      expect(await page.$eval('.world', (el) => getComputedStyle(el).transform)).not.toBe(before)
      expect(await renderCount(page, 'TokensSection')).toBe(0)

      /* the count does see a render: new tokens are one */
      await page.evaluate(() =>
        window.canvasPageHarness.setTokens(
          [{ name: '--color-brand', type: 'color', value: '#0177d3', order: 0, updatedAt: 0, updatedBy: 'Tester' }],
          [],
        ),
      )
      await page.waitForFunction(() => (window.renderCounts.TokensSection ?? 0) > 0)
    })
  })

  /* the camera reaches the screen behind React's back (Stage's store
     subscription), so a zoom or a pan with nothing drawn renders no Stage */
  describe('the Stage on a camera move', () => {
    let page: Page
    beforeEach(async () => {
      page = await pages.open()
      page.setDefaultTimeout(10_000)
      await page.setViewport({ width: 1400, height: 900 })
      await countRenders(page, { Stage: '.stage' })
      await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 800, height: 600 })])
    })

    const zoom = () => page.$eval('[aria-label="Zoom level"] span', (el) => parseInt(el.textContent ?? '', 10))

    it('pans over the panels without selecting text or restyling the editor controls', async () => {
      /* Changing user-select on the document repaints the floating controls on
         press and release, even though React never renders them again. */
      const controls = () =>
        page.$$eval('[data-slot="top-bar"], [data-slot="panel"]', (els) =>
          els.map((el) => getComputedStyle(el).userSelect),
        )
      const camera = () => page.$eval('.world', (el) => getComputedStyle(el).transform)
      const selected = () => page.evaluate(() => window.getSelection()?.toString())
      const before = await controls()
      expect(before.length).toBeGreaterThan(1)
      const start = await camera()
      await page.$eval('[data-slot="top-bar"]', (el) => window.getSelection()?.selectAllChildren(el))
      expect(await selected()).toBeTruthy()
      await page.keyboard.down('Space')
      await page.mouse.move(700, 450)
      await page.mouse.down()
      await page.mouse.move(100, 120, { steps: 5 })
      expect(await camera()).not.toBe(start)
      expect(await selected()).toBe('')
      expect(await controls()).toEqual(before)
      await page.mouse.up()
      await page.keyboard.up('Space')
      expect(await selected()).toBe('')
      expect(await controls()).toEqual(before)
    })

    it('renders no Stage on a zoom or a pan with the default tool', async () => {
      const at = await page.$eval('.stage', (el) => {
        const b = el.getBoundingClientRect()
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
      })
      await page.mouse.move(at.x, at.y)
      const before = await zoom()
      await resetRenderCounts(page)
      await page.keyboard.down('Control')
      for (let step = 0; step < 5; step++) {
        await page.mouse.wheel({ deltaY: 40 })
        await nextFrames(page)
      }
      await page.keyboard.up('Control')
      expect(await zoom()).toBeLessThan(before)
      for (let step = 0; step < 5; step++) {
        await page.mouse.wheel({ deltaX: 60, deltaY: 60 })
        await nextFrames(page)
      }
      /* past the 250ms the Stage waits for the zoom to settle */
      await new Promise((r) => setTimeout(r, 400))
      await nextFrames(page)
      expect(await renderCount(page, 'Stage')).toBe(0)

      /* the count does see a render: a new tool is one */
      await page.keyboard.press('KeyP')
      await page.waitForFunction(() => (window.renderCounts.Stage ?? 0) > 0)
    })
  })

  /* a drag replaces the canvas in the store on every step: the editor page, the
     Stage and the Pages list read none of it that a move changes, and the Layers
     rail shows no frame's box, so none of them draws again while the frame and
     the Inspector, which shows its box, follow the pointer */
  describe('the editor around a frame drag', () => {
    let page: Page
    beforeEach(async () => {
      page = await pages.open()
      page.setDefaultTimeout(10_000)
      await page.setViewport({ width: 1400, height: 900 })
      await countRenders(page, {
        /* the image picker's input, which the page holds a ref to */
        CanvasPage: 'input[accept="image/*,.svg,.pdf,application/pdf"]',
        /* the rail's first row: the frame in front, not the one dragged */
        LayersRow: '[role="treeitem"]',
        /* the element the Stage holds a ref to */
        Stage: '.stage',
        PagesPanel: '[data-slot="pages-panel"]',
      })
      await openCanvasPage(page, [
        canvasFrame({ id: 'a', name: 'A', x: 0, y: 0, width: 200, height: 150 }),
        canvasFrame({ id: 'b', name: 'B', x: 260, y: 0, width: 200, height: 150 }),
        canvasFrame({ id: 'c', name: 'C', x: 520, y: 0, width: 200, height: 150 }),
      ])
    })

    const titleOf = (name: string) =>
      page.$$eval(
        '[data-frame-title]',
        (titles, name) => {
          const box = titles.find((el) => el.textContent?.trim() === name)!.getBoundingClientRect()
          return { x: box.left + 6, y: box.top + box.height / 2 }
        },
        name,
      )
    const inspectorX = () => page.$eval('[aria-label="X position"]', (el) => Number((el as HTMLInputElement).value))

    it('renders none of them while a frame moves, and the Inspector follows it', async () => {
      /* a click on the frame's name selects it and opens the Inspector */
      const at = await titleOf('B')
      await page.mouse.click(at.x, at.y)
      await page.waitForSelector('[aria-label="X position"]')
      expect(await inspectorX()).toBe(260)
      await nextFrames(page)
      await resetRenderCounts(page)

      await page.mouse.down()
      for (let step = 1; step <= 5; step++) {
        await page.mouse.move(at.x + step * 20, at.y + step * 10)
        await nextFrames(page)
      }
      expect((await titleOf('B')).x).toBeGreaterThan(at.x)
      expect(await inspectorX()).toBeGreaterThan(260)
      expect(await renderCount(page, 'CanvasPage')).toBe(0)
      expect(await renderCount(page, 'LayersRow')).toBe(0)
      expect(await renderCount(page, 'Stage')).toBe(0)
      expect(await renderCount(page, 'PagesPanel')).toBe(0)
      await page.mouse.up()

      /* the count does see a render: selecting the row's frame is one */
      await page.click('[role="treeitem"]')
      await page.waitForFunction(() => (window.renderCounts.LayersRow ?? 0) > 0)
    })
  })

  /* With a layer picked, the composer's scope chip names it from the frame's layer tree, a parse of the
     frame's whole HTML. It reads the picked frame alone: a peer dragging another frame, or an agent
     streaming into one, changes the canvas's frames many times a second, and each change used to render
     the composer and parse the picked frame again. */
  describe('the composer while other frames change', () => {
    const doc = (body: string) => `<!doctype html><html><head><style>
  body { margin: 0; font-family: sans-serif }
  h1 { position: absolute; left: 40px; top: 40px; width: 220px; height: 40px; margin: 0 }
</style></head><body>${body}</body></html>`

    const FIELD = 'textarea[aria-label="Ask the Doop Agent"]'
    const ELEMENT_CHIP = '[aria-label="Remove element scope"]'
    const FRAME_CHIP = '[aria-label="Remove frame scope"]'
    const HERO = {
      ...canvasFrame({ id: 'hero', name: 'Hero', x: 0, y: 0, width: 300, height: 200 }),
      html: doc("<h1>You're in.</h1>"),
    }
    const OTHER = { ...canvasFrame({ id: 'other', name: 'Other', x: 400, y: 0, width: 300, height: 200 }) }
    let page: Page

    beforeEach(async () => {
      page = await pages.open()
      page.setDefaultTimeout(10_000)
      await page.setViewport({ width: 1600, height: 1000 })
      await countRenders(page, { PromptBar: FIELD })
      await openCanvasPage(page, [HERO, OTHER])
      await page.waitForSelector(FIELD)
      await waitForFrameZoom(page, 2)
    })

    /** the name the scope chip shows, beside its remove button */
    const chipLabel = (chip: string) =>
      page.$eval(chip, (button) => button.previousElementSibling?.textContent ?? '').catch(() => null)

    /** click the heading in Hero, the frame whose title reads "Hero" */
    async function pickHeading() {
      const h1 = await page.evaluate(() => {
        let frame = [...document.querySelectorAll('[data-frame-title]')].find((t) => t.textContent?.includes('Hero'))
        while (frame && !frame.querySelector('[data-frame-surface]')) frame = frame.parentElement ?? undefined
        const surface = frame!.querySelector('[data-frame-surface]')!
        const r = surface.getBoundingClientRect()
        const scale = r.width / (surface as HTMLElement).offsetWidth
        return { x: r.left + 150 * scale, y: r.top + 60 * scale }
      })
      await page.mouse.click(h1.x, h1.y)
      await expect.poll(() => chipLabel(ELEMENT_CHIP)).toBe("You're in.")
    }

    async function changeOther(patches: { x?: number; html?: string }[]) {
      for (const patch of patches) {
        await page.evaluate((patch) => window.canvasPageHarness.patchFrame('other', patch), patch)
        await nextFrames(page)
      }
    }

    it('renders no composer while a peer drags another frame', async () => {
      await pickHeading()
      await resetRenderCounts(page)
      await changeOther(Array.from({ length: 10 }, (_, step) => ({ x: 400 + step * 10 })))
      expect(await renderCount(page, 'PromptBar')).toBe(0)
    })

    it('renders no composer while an agent streams into another frame', async () => {
      await pickHeading()
      await resetRenderCounts(page)
      let body = ''
      await changeOther(Array.from({ length: 10 }, (_, chunk) => ({ html: doc((body += `<p>Chunk ${chunk}</p>`)) })))
      expect(await renderCount(page, 'PromptBar')).toBe(0)
    })

    it('still names the picked layer anew when its own frame changes', async () => {
      await pickHeading()
      await page.evaluate(
        (html) => window.canvasPageHarness.patchFrame('hero', { html }),
        doc('<h1>Welcome back.</h1>'),
      )
      await expect.poll(() => chipLabel(ELEMENT_CHIP)).toBe('Welcome back.')
    })

    it('still names the picked frame anew when it is renamed', async () => {
      const title = await page.waitForSelector('::-p-xpath(//*[@data-frame-title][contains(., "Hero")])')
      await title!.click()
      await expect.poll(() => chipLabel(FRAME_CHIP)).toBe('Hero')
      await page.evaluate(() => window.canvasPageHarness.patchFrame('hero', { name: 'Landing' }))
      await expect.poll(() => chipLabel(FRAME_CHIP)).toBe('Landing')
    })
  })
})
