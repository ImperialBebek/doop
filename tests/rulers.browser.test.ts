import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { HTTPRequest, Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { Canvas, CanvasGuide, ElementComment, Frame } from '../shared/types'

declare global {
  interface Window {
    rulersHarness: {
      showLimitWall(): void
      seed: (canvas: Canvas) => void
      viewport: (viewport: { x: number; y: number; zoom: number }) => void
      comments: (comments: ElementComment[]) => void
      select: (ids: string[]) => void
      prototype: (on: boolean) => void
      pick: (frameId: string, selector: string) => void
      picked: () => { frameId: string; selector: string } | null
      page: (id: string) => void
      state: () => {
        rulers: boolean
        frames: Frame[]
        guides: CanvasGuide[]
        selectedGuideId: string | null
        viewport: { x: number; y: number; zoom: number }
        snapGuides: unknown[]
      }
      undo: () => Promise<void>
      redo: () => Promise<void>
    }
  }
}

/* The fixture's stage starts 40px down the page; the camera puts the world
   origin 100px into it, at 100%. */
const STAGE_TOP = 40
const CAMERA = { x: 100, y: 100, zoom: 1 }
const screen = (x: number, y: number): [number, number] => [CAMERA.x + x, STAGE_TOP + CAMERA.y + y]

const FRAME: Frame = {
  id: 'f',
  canvasId: 'c',
  pageId: 'first',
  name: 'Card',
  x: 50,
  y: 50,
  width: 200,
  height: 150,
  html: '<!doctype html><html><body style="margin:0;background:#eee"></body></html>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}

describe.skipIf(!findBrowserPath())('rulers and guides', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  let guideRequests: { method: string; id: string; body: Partial<CanvasGuide> | null }[] = []
  let frame = FRAME
  const errors: string[] = []

  async function respond(req: HTTPRequest) {
    const path = new URL(req.url()).pathname
    const guide = path.match(/^\/api\/canvases\/c\/guides\/([\w-]+)$/)
    if (guide) {
      const body = req.postData() ? (JSON.parse(req.postData()!) as Partial<CanvasGuide>) : null
      guideRequests.push({ method: req.method(), id: guide[1]!, body })
      const reply = req.method() === 'PUT' ? { ...body, id: guide[1] } : { ok: true }
      return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(reply) })
    }
    if (path === '/api/frames/f' && req.method() === 'PATCH') {
      frame = { ...frame, ...JSON.parse(req.postData()!) }
      return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(frame) })
    }
    return req.continue()
  }

  async function drag(from: [number, number], to: [number, number], { mod = false } = {}) {
    await page.mouse.move(...from)
    await page.mouse.down()
    if (mod) await page.keyboard.down('Control')
    await page.mouse.move(...to, { steps: 6 })
    await page.mouse.up()
    if (mod) await page.keyboard.up('Control')
  }
  async function toggleRulers() {
    await page.keyboard.down('Shift')
    await page.keyboard.press('R')
    await page.keyboard.up('Shift')
  }
  async function showRulers() {
    await toggleRulers()
    await page.waitForSelector('[data-ruler="top"]')
  }
  const state = () => page.evaluate(() => window.rulersHarness.state())
  const lastGuideRequest = () => guideRequests.at(-1)
  /** rulers on, and a vertical guide dragged out of the left one to x 300 */
  async function addGuide() {
    await showRulers()
    const at = screen(300, 360)
    await drag([10, at[1]], at)
    await page.waitForSelector('[data-guide][data-axis="v"]')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { axis: 'v', at: 300 } })
  }

  beforeEach(async () => {
    page = await pages.open()
    guideRequests = []
    frame = FRAME
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => errors.push(String(err)))
    // Reset preferences between tests while keeping them across reloads within a test.
    const reset = await page.evaluateOnNewDocument(() => {
      try {
        localStorage.removeItem('doop:rulers')
        localStorage.removeItem('doop:view-options')
      } catch {
        /* a frame's document */
      }
    })
    await page.setRequestInterception(true)
    page.on('request', (req) => void respond(req))
    await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 2 })
    await page.goto(fixtureUrl('rulers.html'))
    await page.removeScriptToEvaluateOnNewDocument(reset.identifier)
    await page.waitForFunction(() => !!window.rulersHarness)
    await page.evaluate((f) => {
      window.rulersHarness.seed({
        id: 'c',
        name: 'Rulers',
        frames: [f],
        pages: [{ id: 'first', name: 'Main' }],
        createdAt: 0,
        updatedAt: 0,
      })
    }, FRAME)
    await page.waitForSelector('[aria-label="Canvas tools"]')
    await page.evaluate((vp) => window.rulersHarness.viewport(vp), CAMERA)
    await pageOpened(page)
  })

  afterAll(() => {
    expect(errors).toEqual([])
  })

  it('toggles the rulers with Shift+R and remembers the choice', async () => {
    expect(await page.$('[data-ruler]')).toBeNull()
    await toggleRulers()
    await page.waitForSelector('[data-ruler="top"]')
    expect(await page.$('[data-ruler="left"]')).not.toBeNull()
    expect(await page.evaluate(() => localStorage.getItem('doop:rulers'))).toBe('1')
    await toggleRulers()
    await page.waitForFunction(() => !document.querySelector('[data-ruler]'))
    expect(await page.evaluate(() => localStorage.getItem('doop:rulers'))).toBe('0')

    /* the zoom menu carries the same switch */
    await page.click('[aria-label="Zoom level"]')
    const item = await page.waitForSelector('xpath/.//*[@role="menuitem"][contains(., "Show rulers")]')
    await item!.click()
    await page.waitForSelector('[data-ruler="top"]')
    expect((await state()).rulers).toBe(true)
  })

  it('paints crisp at the device pixel ratio and highlights the selection', async () => {
    await showRulers()
    const size = await page.$eval('[data-ruler="top"]', (el) => {
      const canvas = el as HTMLCanvasElement
      return { width: canvas.width, css: canvas.clientWidth, height: canvas.height, cssHeight: canvas.clientHeight }
    })
    expect(size.width).toBe(size.css * 2)
    expect(size.height).toBe(size.cssHeight * 2)

    /* a pixel inside the frame's span on the top ruler, and one well outside it */
    const sample = (worldX: number) =>
      page.$eval(
        '[data-ruler="top"]',
        (el, x) => {
          const canvas = el as HTMLCanvasElement
          const left = canvas.getBoundingClientRect().left
          const px = Math.round((x - left) * 2)
          return Array.from(canvas.getContext('2d')!.getImageData(px, 4, 1, 1).data)
        },
        screen(worldX, 0)[0],
      )
    const before = await sample(140)
    await page.evaluate(() => window.rulersHarness.select(['f']))
    await page.waitForFunction(
      (x, initial) => {
        const canvas = document.querySelector<HTMLCanvasElement>('[data-ruler="top"]')!
        const px = Math.round((x - canvas.getBoundingClientRect().left) * 2)
        const now = Array.from(canvas.getContext('2d')!.getImageData(px, 4, 1, 1).data)
        return now.join() !== initial.join()
      },
      {},
      screen(140, 0)[0],
      before,
    )
    expect(await sample(600)).toEqual(before)
    await page.evaluate(() => window.rulersHarness.select([]))
  })

  it('drags a guide out of the ruler, showing its position, and saves it', async () => {
    await showRulers()
    const at = screen(300, 360)
    await page.mouse.move(10, at[1])
    await page.mouse.down()
    await page.mouse.move(...at, { steps: 6 })
    expect(await page.$eval('[data-guide-position]', (el) => el.textContent)).toBe('X 300')
    await page.mouse.up()
    await page.waitForSelector('[data-guide][data-axis="v"]')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { pageId: 'first', axis: 'v', at: 300 } })
    expect(await page.$('[data-guide-position]')).toBeNull()
    expect((await state()).guides).toEqual([{ id: expect.any(String), pageId: 'first', axis: 'v', at: 300 }])
  })

  async function seedSection() {
    await page.evaluate((frame) => {
      const section = { id: 'flow', name: 'Flow', x: 400, y: 300, width: 121, height: 160 }
      window.rulersHarness.seed({
        id: 'c',
        name: 'Rulers',
        frames: [frame],
        pages: [{ id: 'first', name: 'Main', sections: [section] }],
        createdAt: 0,
        updatedAt: 0,
      })
    }, FRAME)
  }

  it('remembers free placement of sections, frames and guides across reloads', async () => {
    async function toggleSnap(label: string) {
      await page.click('button[aria-label="Zoom level"]')
      await page.locator(`[role="menuitem"]::-p-text(${label})`).click()
      await page.waitForSelector('[role="menu"]', { hidden: true })
    }
    await toggleSnap('Disable snapping')
    await page.reload()
    await page.waitForFunction(() => !!window.rulersHarness)
    await seedSection()
    await page.waitForSelector('[data-section-title="flow"]')
    await page.evaluate((vp) => window.rulersHarness.viewport(vp), CAMERA)
    await pageOpened(page)
    await showRulers()
    const at = screen(456, 360)
    await drag([10, at[1]], at)
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { at: 456 } })

    await page.mouse.move(...screen(412, 276))
    await page.mouse.down()
    await page.mouse.move(...screen(464, 276), { steps: 6 })
    const left = () => page.$eval('[data-section="flow"]', (el) => el.getBoundingClientRect().left)
    await expect.poll(left).toBe(screen(452, 0)[0])
    expect((await state()).snapGuides).toEqual([])
    await page.keyboard.press('Escape')
    await page.mouse.up()

    await drag(screen(70, 40), screen(216, 40))
    await expect.poll(() => frame.x).toBe(196)
    await toggleSnap('Enable snapping')
    await drag(screen(216, 40), screen(222, 40))
    await expect.poll(() => frame.x).toBe(200)
  })

  it('snaps a ruler guide to a section center, then its left edge to the guide until Escape', async () => {
    await seedSection()
    await showRulers()
    const at = screen(456, 360)
    await drag([10, at[1]], at)
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { axis: 'v', at: 460.5 } })

    const left = () => page.$eval('[data-section="flow"]', (el) => el.getBoundingClientRect().left)
    const { x, y } = await page.$eval('[data-section-title="flow"]', (el) => {
      const rect = el.getBoundingClientRect()
      return { x: rect.left + 12, y: rect.top + 12 }
    })
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 56, y, { steps: 6 })
    await expect.poll(left).toBe(screen(460.5, 0)[0])
    expect((await state()).snapGuides).toMatchObject([{ axis: 'v', at: 460.5 }])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect.poll(left).toBe(screen(400, 0)[0])
    expect((await state()).snapGuides).toEqual([])
    expect((await state()).guides).toMatchObject([{ axis: 'v', at: 460.5 }])
  })

  it('snaps a moved frame onto the guide, and Ctrl moves it freely', async () => {
    await addGuide()
    /* the title sits just above the frame; 46px right puts the right edge at
       296, inside the snap distance of the guide at 300 */
    const title = screen(70, 40)
    await drag(title, [title[0] + 46, title[1]])
    await expect.poll(() => frame.x).toBe(100)
    expect((await state()).frames[0]!.x).toBe(100)
    expect(await page.$$('[data-guide]')).toHaveLength(1)

    /* 6px left leaves the right edge within reach of the guide: only the mod
       key held mid-drag keeps it there */
    const moved = screen(120, 40)
    await drag(moved, [moved[0] - 6, moved[1]], { mod: true })
    await expect.poll(() => frame.x).toBe(94)
    const snapBack = screen(114, 40)
    await drag(snapBack, [snapBack[0] + 5, snapBack[1]])
    await expect.poll(() => frame.x).toBe(100)
  })

  it('drops the snap and its guide the moment Ctrl goes down mid-drag, and takes them back when it comes up', async () => {
    await addGuide()
    /* 46px right puts the right edge at 296, inside the snap distance of the
       guide at 300: held there, the frame sits on it with the guide showing */
    const title = screen(70, 40)
    await page.mouse.move(...title)
    await page.mouse.down()
    await page.mouse.move(title[0] + 46, title[1], { steps: 6 })
    await expect.poll(async () => (await state()).frames[0]!.x).toBe(100)
    expect((await state()).snapGuides).not.toHaveLength(0)
    /* Ctrl alone, the pointer still: the frame lets go of the guide and goes
       where the pointer put it, and the guide line goes with the snap */
    await page.keyboard.down('Control')
    await expect.poll(async () => (await state()).frames[0]!.x).toBe(96)
    expect((await state()).snapGuides).toHaveLength(0)
    await page.keyboard.up('Control')
    await expect.poll(async () => (await state()).frames[0]!.x).toBe(100)
    expect((await state()).snapGuides).not.toHaveLength(0)
    await page.mouse.up()
    await expect.poll(() => frame.x).toBe(100)
  })

  it('moves a guide, undoes it, and removes it by dropping it on its ruler', async () => {
    await addGuide()
    const id = (await state()).guides[0]!.id
    await drag(screen(300, 460), screen(350, 460))
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', id, body: { at: 350 } })
    expect((await state()).guides[0]!.at).toBe(350)

    await page.evaluate(() => window.rulersHarness.undo())
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', id, body: { at: 300 } })
    expect((await state()).guides[0]!.at).toBe(300)

    await drag(screen(300, 460), [8, screen(0, 460)[1]])
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'DELETE', id })
    await page.waitForFunction(() => !document.querySelector('[data-guide]'))

    await page.evaluate(() => window.rulersHarness.undo())
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', id, body: { at: 300 } })
    await page.waitForSelector('[data-guide]')
  })

  it('selects a guide with a click and deletes it with Delete', async () => {
    await addGuide()
    const id = (await state()).guides[0]!.id
    await page.mouse.click(...screen(300, 460))
    await page.waitForSelector('[data-guide][data-selected]')
    expect((await state()).selectedGuideId).toBe(id)
    await page.keyboard.press('Delete')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'DELETE', id })
    await page.waitForFunction(() => !document.querySelector('[data-guide]'))
    /* the frame was not taken along with it */
    expect((await state()).frames).toHaveLength(1)
  })

  it('lets go of a guide once it is hidden, so Delete leaves it alone', async () => {
    await addGuide()
    await page.mouse.click(...screen(300, 460))
    await page.waitForSelector('[data-guide][data-selected]')
    await toggleRulers()
    await page.waitForFunction(() => !document.querySelector('[data-guide]'))
    expect((await state()).selectedGuideId).toBeNull()
    const sent = guideRequests.length
    await page.keyboard.press('Delete')
    await toggleRulers()
    await page.waitForSelector('[data-guide]')
    expect(guideRequests).toHaveLength(sent)
    expect((await state()).guides).toHaveLength(1)
  })

  it('hides the rulers and the guides together on a phone-width layout', async () => {
    await addGuide()
    await page.setViewport({ width: 600, height: 800 })
    await page.waitForFunction(() => !document.querySelector('[data-ruler]'))
    /* no guide is drawn where none snaps */
    expect(await page.$('[data-guide]')).toBeNull()
    await page.setViewport({ width: 1200, height: 800 })
    await page.waitForSelector('[data-ruler="top"]')
    await page.waitForSelector('[data-guide]')
  })

  it('saves a guide dropped on a frame as a frame guide and clips it to the frame', async () => {
    await showRulers()
    const inFrame = screen(120, 120)
    await page.mouse.move(10, inFrame[1])
    await page.mouse.down()
    await page.mouse.move(...inFrame, { steps: 6 })
    expect(await page.$eval('[data-guide-position]', (el) => el.textContent)).toBe('X 70')
    await page.mouse.up()
    await page.waitForSelector('[data-guide][data-axis="v"]')
    await expect.poll(lastGuideRequest).toMatchObject({
      method: 'PUT',
      body: { pageId: 'first', axis: 'v', at: 70, frameId: 'f' },
    })
    const frameGuideId = (await state()).guides[0]!.id
    const lineBox = await page.$eval(`[data-guide="${frameGuideId}"]`, (el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, height: r.height }
    })
    expect(lineBox).toEqual({ top: screen(0, FRAME.y)[1], height: FRAME.height })

    const empty = screen(320, 360)
    await drag([10, empty[1]], empty)
    await expect.poll(lastGuideRequest).toMatchObject({
      method: 'PUT',
      body: { pageId: 'first', axis: 'v', at: 320 },
    })
    expect(lastGuideRequest()!.body).not.toHaveProperty('frameId')
    const canvasGuideId = (await state()).guides.find((g) => g.id !== frameGuideId)!.id
    const canvasBox = await page.$eval(`[data-guide="${canvasGuideId}"]`, (el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, height: r.height }
    })
    expect(canvasBox.top).toBeLessThan(lineBox.top)
    expect(canvasBox.height).toBeGreaterThan(FRAME.height)
  })

  it('moves a frame guide with its frame without sending a guide request', async () => {
    await showRulers()
    const inFrame = screen(120, 120)
    await drag([10, inFrame[1]], inFrame)
    await page.waitForSelector('[data-guide][data-axis="v"]')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { frameId: 'f', at: 70 } })
    const sentBefore = guideRequests.length
    const beforeBox = await page.$eval('[data-guide]', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, top: r.top, height: r.height }
    })

    const title = screen(70, 40)
    await drag(title, [title[0] + 60, title[1] + 40])
    await expect.poll(() => [frame.x, frame.y]).toEqual([110, 90])

    const afterBox = await page.$eval('[data-guide]', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, top: r.top, height: r.height }
    })
    expect(afterBox.x).toBeCloseTo(beforeBox.x + 60, 1)
    expect(afterBox.top).toBeCloseTo(beforeBox.top + 40, 1)
    expect(afterBox.height).toBe(FRAME.height)
    expect(guideRequests).toHaveLength(sentBefore)
  })

  it('clicks and deletes a frame guide without sending on press-and-release', async () => {
    await showRulers()
    const inFrame = screen(120, 120)
    await drag([10, inFrame[1]], inFrame)
    await page.waitForSelector('[data-guide][data-axis="v"]')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', body: { frameId: 'f', at: 70 } })
    const id = (await state()).guides[0]!.id
    const sentBefore = guideRequests.length

    await page.mouse.click(...inFrame)
    await page.waitForSelector('[data-guide][data-selected]')
    expect(guideRequests).toHaveLength(sentBefore)
    expect((await state()).guides[0]).toMatchObject({ id, frameId: 'f', at: 70 })

    await page.keyboard.press('Delete')
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'DELETE', id })
    await page.waitForFunction(() => !document.querySelector('[data-guide]'))

    await page.evaluate(() => window.rulersHarness.undo())
    await expect.poll(lastGuideRequest).toMatchObject({ method: 'PUT', id, body: { frameId: 'f', at: 70 } })
  })

  it('measures from the selected frame to a canvas guide while Alt is held', async () => {
    const other: Frame = { ...FRAME, id: 'g', name: 'Other', x: 350, y: 50, width: 100, height: 150 }
    await page.evaluate(
      (f, o) => {
        window.rulersHarness.seed({
          id: 'c',
          name: 'Rulers',
          frames: [f, o],
          pages: [{ id: 'first', name: 'Main' }],
          guides: [{ id: 'vg', pageId: 'first', axis: 'v', at: 300 }],
          createdAt: 0,
          updatedAt: 0,
        })
      },
      FRAME,
      other,
    )
    await showRulers()
    await page.waitForSelector('[data-guide="vg"]')
    await page.evaluate(() => window.rulersHarness.select(['f']))

    await page.keyboard.down('Alt')
    await page.mouse.move(...screen(300, 300))
    await page.waitForSelector('[data-measure-distance="x"]')
    expect(await page.$eval('[data-measure-distance="x"]', (el) => el.textContent)).toBe('50')

    await page.mouse.move(...screen(400, 120))
    await expect.poll(() => page.$eval('[data-measure-distance="x"]', (el) => el.textContent)).toBe('100')
    await page.keyboard.up('Alt')
  })

  it('snaps a dragged guide to an element edge in the frame and skips snap when Alt is held', async () => {
    const withText: Frame = {
      ...FRAME,
      html: '<!doctype html><html><body style="margin:0;position:relative"><p style="position:absolute;left:48px;top:30px;width:100px;height:24px;margin:0">Hello</p></body></html>',
    }
    await page.evaluate((f) => {
      window.rulersHarness.seed({
        id: 'c',
        name: 'Rulers',
        frames: [f],
        pages: [{ id: 'first', name: 'Main' }],
        createdAt: 0,
        updatedAt: 0,
      })
    }, withText)
    await showRulers()

    const nearLeft = screen(FRAME.x + 44, FRAME.y + 40)
    await page.mouse.move(10, nearLeft[1])
    await page.mouse.down()
    await page.mouse.move(...nearLeft, { steps: 6 })
    await page.waitForSelector('[data-snap-guide]')
    await page.mouse.up()
    await expect.poll(lastGuideRequest).toMatchObject({
      method: 'PUT',
      body: { pageId: 'first', axis: 'v', at: 48, frameId: 'f' },
    })
    await page.waitForFunction(() => !document.querySelector('[data-snap-guide]'))

    const altAt = screen(FRAME.x + 44, FRAME.y + 60)
    await page.keyboard.down('Alt')
    await page.mouse.move(10, altAt[1])
    await page.mouse.down()
    await page.mouse.move(...altAt, { steps: 6 })
    expect(await page.$('[data-snap-guide]')).toBeNull()
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(lastGuideRequest).toMatchObject({
      method: 'PUT',
      body: { pageId: 'first', axis: 'v', at: 44, frameId: 'f' },
    })
  })
})
