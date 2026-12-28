import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest, screenshotPath } from './browser'
import type { Frame } from '../shared/types'
import type { ElementInfo, GeometryEdit } from '../src/lib/frameBridge'
import { ROTATE_ZONE_PX } from '../src/lib/frameRotate'

/* the fixture's harness: the same declaration as elementResize.browser.test.ts,
   which TypeScript merges only while the two stay identical */
declare global {
  interface Window {
    heldResizeReply: MessageEvent | null
    holdResizeReply: boolean
    elementPanelHarness: {
      seed: (frame: Frame) => void
      remote: (frame: Frame) => void
      select: (selector: string) => void
      selectFrame: () => void
      deselect: () => void
      panelOpen: () => boolean
      openPanel: () => void
      picked: () => string[]
      pickAlso: (selector: string) => void
      nudge: (dx: number, dy: number) => boolean
      setTool: (tool: 'select' | 'hand') => void
      setZoom: (zoom: number) => void
      undo: () => Promise<void>
      geometry: (selector: string, edit: GeometryEdit) => Promise<ElementInfo | null>
      redo: () => Promise<void>
    }
  }
}

const HTML =
  '<!doctype html><html><body style="margin:0"><div style="width:100px;height:40px;background:#ddd"></div></body></html>'

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number }

describe.skipIf(!findBrowserPath())('frame rotate zones', () => {
  const pages = pagePerTest()
  let page: Page
  let saved: Frame
  let saves = 0
  let copies: Frame[] = []
  /* while set, a create waits for it: a copy still on its way */
  let createHeld: Promise<void> | null = null
  let failCreate = false
  let deletes: string[] = []
  const errors: string[] = []

  const box = (selector: string) =>
    page.$eval(selector, (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } as Box
    })
  const zone = (corner: string) => box(`[data-frame-rotate-handle="${corner}"]`)
  const centre = async () => {
    const b = await box('[data-frame-surface]')
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
  }
  /** the point `degrees` further clockwise around the frame's centre than `from` */
  const swung = (c: { x: number; y: number }, from: { x: number; y: number }, degrees: number) => {
    const rad = (degrees * Math.PI) / 180
    const dx = from.x - c.x
    const dy = from.y - c.y
    return { x: c.x + dx * Math.cos(rad) - dy * Math.sin(rad), y: c.y + dx * Math.sin(rad) + dy * Math.cos(rad) }
  }
  const cursorOf = (corner: string) =>
    page.$eval(
      `[data-frame-rotate-handle="${corner}"]`,
      (el) => decodeURIComponent(getComputedStyle(el).cursor).match(/data-cursor="([^"]+)"/)?.[1],
    )
  const transform = () => page.$eval('[data-frame-surface]', (el) => (el.parentElement as HTMLElement).style.transform)

  /** a drag from a corner's zone, swinging the pointer `degrees` around the centre */
  async function turn(corner: string, degrees: number, { shift = false, escape = false } = {}) {
    const z = await zone(corner)
    const from = { x: z.left + z.width / 2, y: z.top + z.height / 2 }
    const c = await centre()
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    if (shift) await page.keyboard.down('Shift')
    const mid = swung(c, from, degrees / 2)
    const to = swung(c, from, degrees)
    await page.mouse.move(mid.x, mid.y)
    await page.mouse.move(to.x, to.y, { steps: 4 })
    if (escape) await page.keyboard.press('Escape')
    await page.mouse.up()
    if (shift) await page.keyboard.up('Shift')
  }
  async function reset() {
    await page.evaluate(() => window.elementPanelHarness.setZoom(1))
    await page.evaluate(() => window.elementPanelHarness.deselect())
    saved = { ...saved, x: 40, y: 60, width: 600, height: 500, rotation: undefined, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    await page.waitForSelector('[data-frame-rotate-handle]')
  }

  beforeEach(async () => {
    saves = 0
    copies = []
    createHeld = null
    failCreate = false
    deletes = []
    page = await pages.open()
    page.setDefaultTimeout(5_000)
    page.on('pageerror', (error) => errors.push(String(error)))
    await page.setViewport({ width: 1000, height: 900 })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/frames/f' && request.method() === 'PATCH') {
        saves += 1
        saved = { ...saved, ...JSON.parse(request.postData()!) }
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) })
      } else if (request.method() === 'DELETE' && new URL(request.url()).pathname.startsWith('/api/frames/')) {
        deletes.push(new URL(request.url()).pathname)
        await request.respond({ status: 200, contentType: 'application/json', body: '{}' })
      } else if (new URL(request.url()).pathname === '/api/canvases/c/frames' && request.method() === 'POST') {
        if (createHeld) await createHeld
        if (failCreate) {
          await request.respond({ status: 500, contentType: 'application/json', body: '{"error":"create failed"}' })
          return
        }
        const copy = { ...saved, rotation: undefined, ...JSON.parse(request.postData()!), id: `copy-${copies.length}` }
        copies.push(copy)
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(copy) })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.elementPanelHarness)
    saved = {
      id: 'f',
      canvasId: 'c',
      name: 'Turn',
      x: 40,
      y: 60,
      width: 600,
      height: 500,
      createdAt: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
      html: HTML,
    }
    await reset()
  }, 60_000)

  afterAll(() => {
    expect(errors).toEqual([])
  })

  it('wears a zone just outside each corner, clear of the corner grip, with the rotate cursor', async () => {
    expect(
      await page.$$eval('[data-frame-rotate-handle]', (els) =>
        els.map((e) => e.getAttribute('data-frame-rotate-handle')),
      ),
    ).toEqual(['nw', 'ne', 'se', 'sw'])
    const surface = await box('[data-frame-surface]')
    const se = await zone('se')
    expect(se.width).toBe(ROTATE_ZONE_PX)
    expect(se.height).toBe(ROTATE_ZONE_PX)
    /* past the corner on both axes, and beyond the corner grip's hit box */
    const grip = await box('[data-frame-resize-handle="se"]')
    expect(se.left).toBeGreaterThanOrEqual(grip.right)
    expect(se.top).toBeGreaterThanOrEqual(grip.bottom)
    expect(se.left).toBeGreaterThan(surface.right)
    expect(se.top).toBeGreaterThan(surface.bottom)
    const nw = await zone('nw')
    expect(nw.right).toBeLessThan(surface.left)
    expect(nw.bottom).toBeLessThan(surface.top)
    for (const corner of ['nw', 'ne', 'se', 'sw']) expect(await cursorOf(corner)).toBe('rotate')
    await page.screenshot({ path: screenshotPath('doop-frame-rotate-zones.png') })
  })

  it('keeps the zones at screen size when zoomed in', async () => {
    for (const zoom of [3, 16]) {
      await page.evaluate((z) => window.elementPanelHarness.setZoom(z), zoom)
      expect((await zone('se')).width).toBeCloseTo(ROTATE_ZONE_PX, 3)
    }
    await page.evaluate(() => window.elementPanelHarness.setZoom(1))
  })

  it('turns the frame about its centre, saving once and recording one undo step', async () => {
    const before = saves
    await turn('se', 90)
    await expect.poll(() => saves).toBe(before + 1)
    expect(saved.rotation).toBeCloseTo(90, 1)
    /* the box itself is untouched: the turn is a transform on it */
    expect(saved).toMatchObject({ x: 40, y: 60, width: 600, height: 500 })
    expect(await transform()).toMatch(/^rotate\(9\d(\.\d+)?deg\)$|^rotate\(90deg\)$/)
    expect(await page.$eval('[data-frame-size]', (el) => el.textContent)).toBe('600 × 500')
    /* the turned frame's bounds are the swapped box, around the same centre */
    const b = await box('[data-frame-surface]')
    expect(b.width).toBeCloseTo(500, 0)
    expect(b.height).toBeCloseTo(600, 0)
    expect(b.left + b.width / 2).toBeCloseTo(340, 0)
    expect(b.top + b.height / 2).toBeCloseTo(310, 0)
    await page.evaluate(() => window.elementPanelHarness.undo())
    await expect.poll(() => saved.rotation).toBe(0)
    expect(await transform()).toBe('')
  })

  it('snaps to fifteen degrees with Shift', async () => {
    await reset()
    const before = saves
    await turn('ne', 50, { shift: true })
    await expect.poll(() => saves).toBe(before + 1)
    expect(saved.rotation).toBe(45)
    expect(await transform()).toBe('rotate(45deg)')
    await page.screenshot({ path: screenshotPath('doop-frame-rotate-turned.png') })
  })

  it('turns the rotate cursors with the frame', async () => {
    saved = { ...saved, rotation: 45, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLElement>('[data-frame-surface]')?.parentElement?.style.transform === 'rotate(45deg)',
    )
    /* the glyph is drawn for the north-east corner, so at 45° it turns by the frame's 45° */
    const angle = await page.$eval(
      '[data-frame-rotate-handle="ne"]',
      (el) => decodeURIComponent(getComputedStyle(el).cursor).match(/rotate\((\d+) 12 12\)/)?.[1],
    )
    expect(angle).toBe('45')
  })

  it('resizes a turned frame along its own axes and keeps the far edge still', async () => {
    await reset()
    saved = { ...saved, rotation: 90, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    await page.waitForFunction(() => document.querySelector('[data-frame-resize-handle="e"]'))
    /* turned a quarter, the east grip hangs under the frame's centre */
    const grip = await box('[data-frame-resize-handle="e"]')
    const c = await centre()
    const from = { x: grip.left + grip.width / 2, y: grip.top + grip.height / 2 }
    expect(Math.abs(from.x - c.x)).toBeLessThan(2)
    expect(from.y).toBeGreaterThan(c.y)
    const before = saves
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x, from.y + 20)
    await page.mouse.move(from.x, from.y + 40, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => saves).toBe(before + 1)
    /* 40px of width; the far (west) edge, which sits at the top on the
       canvas, has not moved: the box shifts to keep it there */
    expect(saved).toMatchObject({ x: 20, y: 80, width: 640, height: 500, rotation: 90 })
  })

  it('puts the frame back on Escape and saves nothing', async () => {
    await reset()
    const before = saves
    await turn('sw', 60, { escape: true })
    expect(await transform()).toBe('')
    /* a click on a zone is not a turn either */
    const z = await zone('nw')
    await page.mouse.click(z.left + z.width / 2, z.top + z.height / 2)
    await new Promise((r) => setTimeout(r, 100))
    expect(saves).toBe(before)
    expect(saved.rotation).toBeUndefined()
  })
  it('ends the turn unsaved when the frame goes mid-drag', async () => {
    await reset()
    saved = { ...saved, rotation: 30, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    await page.waitForSelector('[data-frame-rotate-handle]')
    const before = saves
    const z = await zone('se')
    const from = { x: z.left + z.width / 2, y: z.top + z.height / 2 }
    const to = swung(await centre(), from, 40)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 4 })
    /* a peer deletes the frame while the pointer is still down */
    await page.evaluate((frame) => window.elementPanelHarness.remote(frame), { ...saved, id: 'other' })
    await page.mouse.up()
    await new Promise((r) => setTimeout(r, 100))
    /* the release used to read the missing frame as unturned and save 0° */
    expect(saves).toBe(before)
    expect(saved.rotation).toBe(30)
  })

  it('ends the turn unsaved when a peer moves the frame to another page mid-drag', async () => {
    await reset()
    saved = { ...saved, rotation: 30, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    await page.waitForSelector('[data-frame-rotate-handle]')
    const before = saves
    const z = await zone('se')
    const from = { x: z.left + z.width / 2, y: z.top + z.height / 2 }
    const to = swung(await centre(), from, 40)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 4 })
    /* still in the canvas, but on a page nobody here is looking at */
    await page.evaluate((frame) => window.elementPanelHarness.remote(frame), { ...saved, pageId: 'elsewhere' })
    await page.mouse.move(to.x + 30, to.y + 30, { steps: 2 })
    await page.mouse.up()
    await new Promise((r) => setTimeout(r, 100))
    expect(saves).toBe(before)
    expect(saved.rotation).toBe(30)
  })

  it('⌥-drag leaves the original at its origin unsaved and lands the copy where the drag ended', async () => {
    await reset()
    saved = { ...saved, rotation: 30, updatedAt: saved.updatedAt + 1 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    const before = copies.length
    const patches = saves
    await page.mouse.move(from.x, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(from.x + 80, from.y + 40, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(() => copies.length).toBe(before + 1)
    /* the copy takes the drag's travel and keeps the rotation and size; the
       original never moves: no PATCH for it at all */
    expect(copies[before]).toMatchObject({ rotation: 30, x: 120, y: 100, width: 600, height: 500 })
    expect(saves).toBe(patches)
    expect(saved).toMatchObject({ x: 40, y: 60 })
    /* the original is put back at its origin once the copy is in */
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).find(
            (f) => f.id === 'f',
          )?.x,
      )
      .toBe(40)
    /* one undo step takes the copy away */
    await page.evaluate(() => window.elementPanelHarness.undo())
    await expect
      .poll(async () => (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).length)
      .toBe(1)
  })

  it('shows the copy at the origin when ⌥ is pressed mid-drag, writing nothing before the release', async () => {
    const traffic: string[] = []
    page.on('request', (r) => traffic.push(`${r.method()} ${r.url()}`))
    await reset()
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    const before = copies.length
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 40, from.y + 20, { steps: 2 })
    await page.keyboard.down('Alt')
    await page.mouse.move(from.x + 80, from.y + 40, { steps: 3 })
    /* the stand-in is at the origin already, and no create request has gone out */
    await expect
      .poll(async () => (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).length)
      .toBe(2)
    const frames = await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])
    expect(frames.some((f) => f.id !== 'f' && f.x === 40 && f.y === 60)).toBe(true)
    expect(copies.length).toBe(before)
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(() => copies.length).toBe(before + 1)
    expect(copies[before]).toMatchObject({ x: 120, y: 100, width: 600, height: 500 })
    expect(saved).toMatchObject({ x: 40, y: 60 })
    /* the stand-in is never written anywhere: no request names it */
    expect(traffic.filter((t) => t.includes('dup-'))).toEqual([])
  })

  it('is a plain move when ⌥ is let go before the release, leaving no copy behind', async () => {
    await reset()
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    const before = copies.length
    const patches = saves
    await page.mouse.move(from.x, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(from.x + 40, from.y + 20, { steps: 2 })
    await page.keyboard.up('Alt')
    await page.mouse.move(from.x + 80, from.y + 40, { steps: 3 })
    /* the stand-in at the origin is gone again */
    await expect
      .poll(async () => (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).length)
      .toBe(1)
    await page.mouse.up()
    await expect.poll(() => saves).toBe(patches + 1)
    expect(copies.length).toBe(before)
    expect(saved).toMatchObject({ x: 120, y: 100 })
    const frames = await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])
    expect(frames).toHaveLength(1)
  })

  it('leaves no stand-in behind when ⌥ is let go over another frame', async () => {
    await reset()
    const other = { ...saved, id: 'other', x: 500, y: 300 }
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), saved)
    await page.evaluate((frame) => {
      const store = window.commentPositionStore.getState()
      if (store.canvas) store.setCanvas({ ...store.canvas, frames: [...store.canvas.frames, frame] })
    }, other)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    await page.mouse.move(from.x, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(from.x + 460, from.y + 250, { steps: 4 })
    /* the stand-in shows while ⌥ is held */
    await expect
      .poll(async () => (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).length)
      .toBe(3)
    await page.mouse.up()
    await page.keyboard.up('Alt')
    /* and once the copy is created, no stand-in frame is left in the store */
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])).filter((f) =>
            f.id.startsWith('dup-'),
          ).length,
      )
      .toBe(0)
  })

  it('creates nothing when Escape ends an ⌥ drag, the frame back at its origin', async () => {
    await reset()
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    const before = copies.length
    const patches = saves
    await page.mouse.move(from.x, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(from.x + 80, from.y + 40, { steps: 4 })
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await new Promise((r) => setTimeout(r, 300))
    expect(copies.length).toBe(before)
    expect(saves).toBe(patches)
    const frames = await page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ x: 40, y: 60 })
  })

  const storeFrames = () => page.evaluate(() => window.commentPositionStore.getState().canvas?.frames ?? [])
  /** hold every create until the returned function is called */
  const holdCreates = () => {
    let release = () => {}
    createHeld = new Promise<void>((r) => (release = r))
    return () => {
      createHeld = null
      release()
    }
  }
  async function altDrag(dx: number, dy: number) {
    const title = await box('[data-frame-title]')
    const from = { x: title.left + title.width / 2, y: title.top + title.height / 2 }
    await page.mouse.move(from.x, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 4 })
    return from
  }

  it('is a plain move when ⌥ is let go over another frame with the pointer still down', async () => {
    await reset()
    const other = { ...saved, id: 'other', x: 500, y: 300 }
    await page.evaluate((frame) => {
      const store = window.commentPositionStore.getState()
      if (store.canvas) store.setCanvas({ ...store.canvas, frames: [...store.canvas.frames, frame] })
    }, other)
    await page.evaluate(() => window.elementPanelHarness.selectFrame())
    const before = copies.length
    const patches = saves
    const from = await altDrag(460, 250)
    await expect.poll(async () => (await storeFrames()).length).toBe(3)
    await page.keyboard.up('Alt')
    await page.mouse.move(from.x + 470, from.y + 255, { steps: 2 })
    await page.mouse.up()
    await expect.poll(() => saves).toBe(patches + 1)
    expect(saved).toMatchObject({ x: 40 + 470, y: 60 + 255 })
    await new Promise((r) => setTimeout(r, 200))
    expect(copies.length).toBe(before)
    expect((await storeFrames()).filter((f) => f.id.startsWith('dup-'))).toEqual([])
  })

  it('puts the original back at once on release, so a slow copy never undoes a newer edit', async () => {
    await reset()
    const release = holdCreates()
    await altDrag(80, 40)
    await page.mouse.up()
    await page.keyboard.up('Alt')
    /* the original is home and its stand-in holds the drop, before the copy exists */
    const frames = await storeFrames()
    expect(frames.find((f) => f.id === 'f')).toMatchObject({ x: 40, y: 60 })
    expect(frames.find((f) => f.id.startsWith('dup-'))).toMatchObject({ x: 120, y: 100 })
    /* a newer edit of the original meanwhile */
    await page.evaluate(() => window.commentPositionStore.getState().patchFrameLocal('f', { x: 300 }))
    release()
    await expect.poll(() => copies.length).toBe(1)
    await expect.poll(async () => (await storeFrames()).some((f) => f.id === 'copy-0')).toBe(true)
    const after = await storeFrames()
    expect(after.find((f) => f.id === 'f')?.x).toBe(300)
    expect(after.filter((f) => f.id.startsWith('dup-'))).toEqual([])
  })

  it('keeps a newer edit of the original when a delayed copy fails', async () => {
    await reset()
    const patches = saves
    const release = holdCreates()
    failCreate = true
    await altDrag(80, 40)
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await page.evaluate(() => window.commentPositionStore.getState().patchFrameLocal('f', { x: 300 }))
    release()
    await expect.poll(async () => (await storeFrames()).filter((f) => f.id.startsWith('dup-')).length).toBe(0)
    await new Promise((r) => setTimeout(r, 200))
    const after = await storeFrames()
    expect(after.find((f) => f.id === 'f')?.x).toBe(300)
    expect(saves).toBe(patches)
  })

  it('waits for a pending copy before an undo, then undoes the copy', async () => {
    await reset()
    const release = holdCreates()
    await altDrag(80, 40)
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await page.evaluate(() => {
      void window.elementPanelHarness.undo()
    })
    release()
    await expect.poll(() => deletes).toContain('/api/frames/copy-0')
    await expect.poll(async () => (await storeFrames()).map((f) => f.id)).toEqual(['f'])
    expect(saved).toMatchObject({ x: 40, y: 60 })
  })

  it('takes the stand-ins away when the pointer is cancelled mid-drag', async () => {
    await reset()
    const before = copies.length
    await altDrag(80, 40)
    await expect.poll(async () => (await storeFrames()).length).toBe(2)
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })))
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await new Promise((r) => setTimeout(r, 200))
    expect(copies.length).toBe(before)
    const frames = await storeFrames()
    expect(frames.map((f) => f.id)).toEqual(['f'])
    expect(frames[0]).toMatchObject({ x: 40, y: 60 })
  })
})
