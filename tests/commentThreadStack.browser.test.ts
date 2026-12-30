import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest, waitForFrameZoom } from './browser'
import { pageOpened } from './canvasPageFixture'
import type { ElementComment, Frame } from '../shared/types'

/* An open comment thread paints above every frame on the page and above any
   frame's size badge, also when its own frame is not selected and a frame in
   front overlaps where it opens. It stays on its pin while the camera pans and
   zooms, as Figma's does. */

const frame = (id: string, x: number, createdAt: number, rotation?: number): Frame => ({
  id,
  canvasId: 'c',
  pageId: 'first',
  name: id,
  x,
  y: 0,
  width: 200,
  height: 300,
  html: '<!doctype html><html><body style="margin:0;background:#eee"></body></html>',
  createdAt,
  updatedAt: createdAt,
  updatedBy: 'Tester',
  ...(rotation ? { rotation } : {}),
})

/* `front` is made later, so it stacks over `back`'s right half */
const frames = (rotation?: number) => [frame('back', 0, 0, rotation), frame('front', 120, 1)]

const COMMENT: ElementComment = {
  id: 'thread',
  canvasId: 'c',
  frameId: 'back',
  x: 90,
  y: 20,
  snippet: '',
  from: 'Tester',
  text: 'Behind?',
  at: 0,
}

describe.skipIf(!findBrowserPath())('comment thread stacking', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  const errors: string[] = []

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => errors.push(String(err)))
    await page.setViewport({ width: 1200, height: 800 })
  })

  async function seed(rotation?: number, comment: ElementComment = COMMENT, seededFrames = frames(rotation)) {
    await page.goto(fixtureUrl('rulers.html'))
    await page.waitForFunction(() => !!window.rulersHarness)
    await page.evaluate(
      (frames, c) => {
        window.rulersHarness.seed({
          id: 'c',
          name: 'Stack',
          frames,
          pages: [{ id: 'first', name: 'Main' }],
          createdAt: 0,
          updatedAt: 0,
        })
        window.rulersHarness.comments([c])
      },
      seededFrames,
      comment,
    )
    await page.waitForSelector('[aria-label="Canvas tools"]')
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 1 }))
    await pageOpened(page)
    await waitForFrameZoom(page, seededFrames.length)
  }

  afterAll(() => {
    expect(errors).toEqual([])
  })

  async function expectThreadOnTop() {
    const pin = await page.waitForSelector('[aria-label^="Tester:"]')
    await pin!.click()
    const popover = await page.waitForSelector('[data-comment-popover]')
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getTiming().iterations !== Infinity)
          .map((a) => a.finished),
      ),
    )
    const box = (await popover!.boundingBox())!
    /* a point of the popover over the front frame, whose document is there too */
    const x = box.x + box.width - 20
    const y = box.y + box.height / 2
    const stack = await page.evaluate(
      (x, y) =>
        document
          .elementsFromPoint(x, y)
          .map((el) =>
            el.closest('[data-comment-popover]')
              ? 'popover'
              : el.tagName === 'IFRAME'
                ? el.getAttribute('title')
                : null,
          )
          .filter(Boolean),
      x,
      y,
    )
    expect(stack).toContain('front')
    expect(stack[0]).toBe('popover')
  }

  /* where the open thread sits relative to its pin */
  async function offsetFromPin() {
    const pin = (await (await page.$('[aria-label^="Tester:"]'))!.boundingBox())!
    const popover = (await (await page.$('[data-comment-popover]'))!.boundingBox())!
    return { x: Math.round(popover.x - pin.x), y: Math.round(popover.y - pin.y) }
  }

  it('edits a frame comment in place without closing its pin or posting another reply', async () => {
    const note = { ...COMMENT, fromUserId: 'u' }
    const edits: string[] = []
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (!path.startsWith('/api/')) return void request.continue()
      if (path === '/api/comments/thread' && request.method() === 'PATCH') edits.push(request.postData() ?? '')
      const body =
        path === '/api/auth/get-session' ? { user: { id: 'u', name: 'Tester' }, session: { id: 's', userId: 'u' } } : []
      void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    })
    await seed(undefined, note)
    await (await page.waitForSelector('[aria-label^="Tester:"]'))!.click()
    const edit = 'button[aria-label="Edit comment"]'
    const field = 'textarea[aria-label="Edit comment"]'
    await (await page.waitForSelector(edit))!.click()
    await page.waitForSelector(field)
    await page.keyboard.press('Escape')
    await (await page.waitForSelector(edit))!.click()
    await page.waitForSelector(field)
    await page.keyboard.press('End')
    await page.keyboard.type(' Corrected')
    await page.keyboard.down('Control')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Control')
    await page.waitForSelector(edit)
    expect(edits.map((body) => JSON.parse(body))).toEqual([{ text: 'Behind? Corrected' }])
    await page.evaluate((c) => window.rulersHarness.comments([c]), { ...note, text: 'Behind? Corrected', editedAt: 5 })
    await page.waitForSelector('[aria-label="Tester: Behind? Corrected"]')
    expect(await page.$eval('[data-comment-popover]', (e) => e.textContent)).toContain('Behind? Corrected (edited)')
  })

  it('previews a frame comment on hover and focus, then opens the thread', async () => {
    await seed(undefined, { ...COMMENT, from: 'Robin Ortiz' })
    await page.evaluate(() => window.rulersHarness.viewport({ x: 40, y: 40, zoom: 0.4 }))
    const pin = (await page.waitForSelector('[aria-label="Robin Ortiz: Behind?"]'))!
    await pin.hover()
    const preview = '[data-comment-preview]'
    await page.waitForSelector(preview)
    expect(await page.$eval(preview, (el) => el.textContent)).toContain('Behind?')
    expect(await page.$('[data-comment-popover]')).toBeNull()

    await page.mouse.move(700, 400)
    await page.waitForSelector(preview, { hidden: true })
    await pin.focus()
    await page.waitForSelector(preview)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-comment-popover] b')
    expect(await page.evaluate(() => document.activeElement?.matches('[data-comment-popover] textarea'))).toBe(true)
    await page.waitForSelector(preview, { hidden: true })
  })

  it('keeps only one thread open across frames and dismisses it on an outside click', async () => {
    await seed()
    const front = { ...COMMENT, id: 'front-note', frameId: 'front', x: 170, y: 180, text: 'Front note' }
    const canvas = { ...COMMENT, id: 'canvas-note', frameId: undefined, pageId: 'first', x: 480, text: 'Canvas note' }
    await page.evaluate((comments) => window.rulersHarness.comments(comments), [COMMENT, front, canvas])
    const popover = '[data-comment-popover]'
    const backPin = '[aria-label="Tester: Behind?"]'
    const frontPin = '[aria-label="Tester: Front note"]'
    const canvasPin = '[aria-label="Tester: Canvas note"]'
    await page.click(backPin)
    const field = (await page.waitForSelector(`${popover} textarea`, { visible: true }))!
    await field.click()
    await page.keyboard.type('My reply')
    await page.focus(frontPin)
    await page.keyboard.press('Enter')
    expect(await page.evaluate((selector) => document.activeElement?.matches(selector), `${popover} textarea`)).toBe(
      true,
    )
    expect(await page.$$eval(popover, (threads) => threads.map((thread) => thread.textContent))).toEqual([
      expect.stringContaining('Front note'),
    ])

    await page.click(canvasPin)
    expect(await page.$$eval(popover, (threads) => threads.map((thread) => thread.textContent))).toEqual([
      expect.stringContaining('Canvas note'),
    ])
    await page.click(backPin)
    expect(await page.$eval(`${popover} textarea`, (field) => field.value)).toBe('My reply')
    await page.mouse.click(680, 400)
    await page.waitForSelector(popover, { hidden: true })
  })

  it('closes a new comment when the keyboard opens a pin elsewhere', async () => {
    await seed()
    const canvas = { ...COMMENT, id: 'canvas-note', frameId: undefined, pageId: 'first', x: 480, text: 'Canvas note' }
    await page.evaluate((comments) => window.rulersHarness.comments(comments), [COMMENT, canvas])
    await page.click('[aria-label^="Comment mode"]')

    async function openPin(label: string) {
      await page.waitForSelector('[data-comment-ui] textarea', { visible: true })
      await page.focus(`[aria-label="${label}"]`)
      await page.keyboard.press('Enter')
      await page.waitForSelector('[data-comment-popover] textarea', { visible: true })
      expect(await page.$$('[data-comment-ui] textarea')).toHaveLength(1)
      await page.keyboard.press('Escape')
      await page.waitForSelector('[data-comment-ui] textarea', { hidden: true })
    }

    await page.mouse.click(680, 400)
    await openPin('Tester: Behind?')
    await page.mouse.click(100, 230)
    await openPin('Tester: Canvas note')
  })

  it('dismisses a thread when clicking into an editable frame', async () => {
    await seed(undefined, COMMENT, [
      {
        ...frame('back', 0, 0),
        html: '<p id="text" style="position:absolute;left:40px;top:224px;margin:0">Editable text</p>',
      },
    ])
    const doc = (await (await page.waitForSelector('iframe[title="back"]'))!.contentFrame())!
    const text = (await (await doc.waitForSelector('#text'))!.boundingBox())!
    await page.mouse.click(text.x + 15, text.y + 8, { count: 2, delay: 60 })
    await doc.waitForSelector('#text[contenteditable]')
    /* Collapse the double-click selection so the next drag selects text
       instead of dragging the whole paragraph. */
    await page.mouse.click(text.x + 15, text.y + 8)

    await page.click('[aria-label="Tester: Behind?"]')
    await page.waitForSelector('[data-comment-popover]', { visible: true })
    /* A text drag can finish far away or back within the click threshold. */
    for (const returnToStart of [true, false]) {
      await page.mouse.move(text.x + 15, text.y + 8)
      await page.mouse.down()
      await page.mouse.move(text.x + 65, text.y + 8, { steps: 5 })
      if (returnToStart) await page.mouse.move(text.x + 16, text.y + 8, { steps: 5 })
      await page.mouse.up()
      /* Give the editor a paint to handle any click relayed from the frame. */
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      expect(await page.$('[data-comment-popover]')).not.toBeNull()
    }
    await page.mouse.click(text.x + 15, text.y + 8)
    await page.waitForSelector('[data-comment-popover]', { hidden: true, timeout: 3000 })
    expect(await doc.$('#text[contenteditable]')).not.toBeNull()
  })

  it('keeps a thread open during a pan and restores pin focus on Escape', async () => {
    await seed()
    const pin = '[aria-label="Tester: Behind?"]'
    const popover = '[data-comment-popover]'
    await page.click(pin)
    await page.waitForSelector(popover, { visible: true })
    await page.keyboard.down('Space')
    await page.mouse.move(680, 400)
    await page.mouse.down()
    await page.mouse.move(740, 400, { steps: 6 })
    expect(await page.evaluate(() => window.rulersHarness.state().viewport.x)).toBe(100)
    /* A pan that comes back to the exact starting point is still a pan. */
    await page.mouse.move(680, 400, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.up('Space')
    expect(await page.evaluate(() => window.rulersHarness.state().viewport.x)).toBe(40)
    expect(await page.$(popover)).not.toBeNull()

    await page.focus(`${popover} textarea`)
    await page.keyboard.type('Keep my draft')
    await page.evaluate(() => window.rulersHarness.showLimitWall())
    await (await page.waitForSelector('[data-slot="modal"] button[aria-label="Close"]'))!.click()
    await page.waitForSelector('[data-slot="modal"]', { hidden: true })
    expect(await page.$eval(`${popover} textarea`, (field) => field.value)).toBe('Keep my draft')
    await page.focus(`${popover} textarea`)
    await page.keyboard.press('Escape')
    await page.waitForSelector(popover, { hidden: true })
    expect(await page.evaluate((pin) => document.activeElement?.matches(pin), pin)).toBe(true)
  })

  it('stays on its pin while the camera zooms and pans', async () => {
    await seed()
    await (await page.waitForSelector('[aria-label^="Tester:"]'))!.click()
    await page.waitForSelector('[data-comment-popover]')
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
    const before = await offsetFromPin()
    for (const viewport of [
      { x: 40, y: 40, zoom: 2.5 },
      { x: -120, y: 10, zoom: 0.4 },
      { x: 100, y: 10, zoom: 1.3 },
    ]) {
      await page.evaluate((viewport) => window.rulersHarness.viewport(viewport), viewport)
      expect(await offsetFromPin()).toEqual(before)
    }
  })

  it("paints above another frame's size badge", async () => {
    /* the pin sits by back's bottom edge, so the thread hangs over the badge
       under front, which is selected */
    await seed(undefined, { ...COMMENT, x: 100, y: 285 })
    await page.evaluate(() => window.rulersHarness.select(['front']))
    const badge = (await (await page.waitForSelector('[data-frame-size]'))!.boundingBox())!
    await (await page.waitForSelector('[aria-label^="Tester:"]'))!.click()
    const popover = (await (await page.waitForSelector('[data-comment-popover]'))!.boundingBox())!
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
    const left = Math.max(badge.x, popover.x)
    const right = Math.min(badge.x + badge.width, popover.x + popover.width)
    const top = Math.max(badge.y, popover.y)
    const bottom = Math.min(badge.y + badge.height, popover.y + popover.height)
    expect(right > left && bottom > top).toBe(true)
    const stack = await page.evaluate(
      (x, y) => {
        /* the badge takes no pointer events, which hit testing would skip */
        document.querySelector<HTMLElement>('[data-frame-size]')!.style.pointerEvents = 'auto'
        return document
          .elementsFromPoint(x, y)
          .map((el) =>
            el.closest('[data-comment-popover]') ? 'popover' : el.closest('[data-frame-size]') ? 'badge' : null,
          )
          .filter(Boolean)
      },
      (left + right) / 2,
      (top + bottom) / 2,
    )
    expect(stack[0]).toBe('popover')
  })

  it('draws the composer above the prototype connectors', async () => {
    await seed()
    /* room above the frame, where its composer opens */
    await page.evaluate(() => window.rulersHarness.viewport({ x: 300, y: 400, zoom: 1 }))
    await page.click('[aria-label^="Prototype mode"]')
    const overlay = await page.waitForSelector('[data-prototype-overlay]')
    await page.click('[aria-label^="Comment mode"]')
    /* the Comment tool on a frame's name comments on the frame */
    await (await page.waitForSelector('[data-frame-title]'))!.click()
    const field = (await page.waitForSelector('[data-comment-ui] textarea'))!
    const box = (await field.boundingBox())!
    /* the connectors' layer, stretched over the composer and made to take the
       pointer, which hit testing would otherwise skip */
    await overlay!.evaluate((svg) => {
      Object.assign((svg as SVGElement).style, {
        left: '-2000px',
        top: '-2000px',
        width: '5000px',
        height: '5000px',
        pointerEvents: 'auto',
      })
    })
    const top = await page.evaluate(
      (x, y) => document.elementFromPoint(x, y)?.tagName,
      box.x + box.width / 2,
      box.y + box.height / 2,
    )
    expect(top).toBe('TEXTAREA')
  })

  it('opens above a frame in front of its own', async () => {
    await seed()
    await expectThreadOnTop()
  })

  it('opens above a frame in front of its own when that frame is turned', async () => {
    await seed(4)
    await expectThreadOnTop()
  })
})
