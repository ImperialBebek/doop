import { describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

const board = canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 294, height: 256 })
const LAYERS = '[data-slot="panel"]:has([aria-label="Resize Layers panel"])'
const AGENTS = '[data-slot="panel"]:has([aria-label="Resize Agents panel"])'
const FIND = '[data-slot="find"] input'
const INSPECT_ELEMENT = '[role="toolbar"] button[aria-label="Element properties"]'
const LAYERS_BUTTON = '[role="toolbar"][aria-label="Layers panel"] button[aria-label^="Layers"]'

/* The layout is the window's width and its pointer together (readCanvasLayout), and part of what follows it is CSS. */
describe.skipIf(!findBrowserPath())('the canvas layout by width and pointer', () => {
  const pages = pagePerTest()

  function resize(page: Page, width: number, pointer: 'mouse' | 'touch') {
    const touch = pointer === 'touch'
    return page.setViewport({ width, height: 916, isMobile: touch, hasTouch: touch })
  }

  it.each([
    { width: 639, pointer: 'mouse', rail: 'bottom' },
    { width: 640, pointer: 'mouse', rail: 'side' },
    { width: 900, pointer: 'mouse', rail: 'side' },
    { width: 901, pointer: 'mouse', rail: 'side' },
    { width: 640, pointer: 'touch', rail: 'bottom' },
    { width: 900, pointer: 'touch', rail: 'bottom' },
    { width: 901, pointer: 'touch', rail: 'side' },
  ] as const)('puts the tool rail at the $rail at $width px with a $pointer', async ({ width, pointer, rail }) => {
    const page = await pages.open()
    await resize(page, width, pointer)
    await openCanvasPage(page, [board])
    const seen = await page.evaluate(() => {
      const tools = document.querySelector('[role="toolbar"][aria-label="Canvas tools"]')!
      const box = tools.getBoundingClientRect()
      const bar = document.querySelector('[data-slot="top-bar"]')!.getBoundingClientRect()
      return {
        orientation: tools.getAttribute('aria-orientation'),
        drawn: box.width > box.height ? 'horizontal' : 'vertical',
        clearOfTheBar: box.top >= bar.bottom,
        alongTheBottom: box.top > innerHeight / 2,
      }
    })
    const orientation = rail === 'bottom' ? 'horizontal' : 'vertical'
    expect(seen).toEqual({
      orientation,
      drawn: orientation,
      clearOfTheBar: true,
      alongTheBottom: rail === 'bottom',
    })
  })

  it('starts a narrow window with Layers closed and leaves the choice made in a wide one alone', async () => {
    const page = await pages.open()
    await resize(page, 760, 'mouse')
    await openCanvasPage(page, [board])
    const saved = () => page.evaluate(() => localStorage.getItem('doop:layers-open'))
    expect(await page.$(LAYERS)).toBeNull()

    await page.click(LAYERS_BUTTON)
    await page.waitForSelector(LAYERS)
    await page.click(`${LAYERS} button[aria-label="Collapse panel"]`)
    await page.waitForSelector(LAYERS, { hidden: true })
    expect(await saved()).toBeNull()

    await resize(page, 1440, 'mouse')
    await page.waitForSelector(LAYERS)
    await resize(page, 760, 'mouse')
    await page.waitForSelector(LAYERS, { hidden: true })
  })

  it.each([
    { width: 760, pointer: 'mouse', size: '12.5px' },
    { width: 1440, pointer: 'mouse', size: '12.5px' },
    /* under 16px, iOS zooms into a focused field */
    { width: 760, pointer: 'touch', size: '16px' },
  ] as const)('draws the Find field at $size at $width px with a $pointer', async ({ width, pointer, size }) => {
    const page = await pages.open()
    await resize(page, width, pointer)
    await openCanvasPage(page, [board])
    await page.keyboard.down('Meta')
    await page.keyboard.press('f')
    await page.keyboard.up('Meta')
    await page.waitForSelector(FIND)
    expect(await page.$eval(FIND, (el) => getComputedStyle(el).fontSize)).toBe(size)
  })

  it('keeps Layers open while its rows are picked in a narrow window, until the properties are asked for', async () => {
    const page = await pages.open()
    await resize(page, 760, 'mouse')
    const html = '<body><p id="one">One</p><p id="two">Two</p></body>'
    await openCanvasPage(page, [{ ...board, html }])
    await page.click(LAYERS_BUTTON)
    await page.waitForSelector('[role="treeitem"][data-row-key="board"]')
    await page.click('[role="treeitem"][data-row-key="board"]')
    await page.waitForSelector('[role="treeitem"][data-row-key="board|#one"]')
    for (const id of ['one', 'two']) {
      await page.keyboard.press('ArrowDown')
      await page.waitForSelector(`[role="treeitem"][data-row-key="board|#${id}"][aria-selected="true"]`)
    }

    await page.click(INSPECT_ELEMENT)
    await page.waitForSelector(LAYERS, { hidden: true })
    expect(await page.$(INSPECT_ELEMENT)).toBeNull()
  })

  it('opens with Agents in a wide window only, and keeps it when that window is narrowed', async () => {
    const page = await pages.open()
    await resize(page, 760, 'mouse')
    await openCanvasPage(page, [board])
    expect(await page.$(AGENTS)).toBeNull()

    await resize(page, 1440, 'mouse')
    await page.reload()
    await page.waitForFunction(() => 'canvasPageHarness' in window)
    await page.waitForSelector(AGENTS)
    await resize(page, 760, 'mouse')
    await page.waitForSelector(LAYERS, { hidden: true })
    expect(await page.$(AGENTS)).not.toBeNull()
  })

  it('draws the phone strip as the desktop rail on its side', async () => {
    const page = await pages.open()
    /* the rail's thickness, and where each part starts and ends along it */
    const measure = async (width: number) => {
      await resize(page, width, 'touch')
      await page.waitForSelector(
        `[aria-label="Canvas tools"][aria-orientation="${width < 901 ? 'horizontal' : 'vertical'}"] [aria-label="Section"]`,
        { visible: true },
      )
      return page.evaluate(() => {
        const tools = document.querySelector('[role="toolbar"][aria-label="Canvas tools"]')!
        const bar = tools.getBoundingClientRect()
        const across = bar.width > bar.height
        const parts = [...tools.querySelectorAll('[data-slot="toolbar-button"], [data-slot="toolbar-divider"]')]
        return {
          thickness: across ? bar.height : bar.width,
          length: across ? bar.width : bar.height,
          parts: parts.map((part) => {
            const box = part.getBoundingClientRect()
            return across
              ? { start: box.left - bar.left, length: box.width, inset: box.top - bar.top, thickness: box.height }
              : { start: box.top - bar.top, length: box.height, inset: box.left - bar.left, thickness: box.width }
          }),
        }
      })
    }
    await resize(page, 901, 'touch')
    await openCanvasPage(page, [board])
    const rail = await measure(901)
    expect(await measure(900)).toEqual(rail)
  })

  it('leaves a finger more room than the button it sees', async () => {
    const page = await pages.open()
    await resize(page, 390, 'touch')
    await openCanvasPage(page, [board])
    const hand = await page.$eval('[aria-label="Canvas tools"] [aria-label="Hand"]', (button) => {
      const { left, right, top, bottom } = button.getBoundingClientRect()
      return { middle: (left + right) / 2, right, top, bottom }
    })
    const toolAfterTap = async (x: number, y: number) => {
      await page.click('[aria-label="Canvas tools"] [aria-label="Select"]')
      await page.mouse.click(x, y)
      return page.evaluate(() => window.canvasPageHarness.tool())
    }
    expect(await toolAfterTap(hand.middle, hand.top - 3)).toBe('hand')
    expect(await toolAfterTap(hand.middle, hand.bottom + 3)).toBe('hand')
    /* the 2px between two buttons belong to one or the other */
    expect(['hand', 'frame']).toContain(await toolAfterTap(hand.right + 1, hand.top + 1))
  })

  /* one list (CanvasActions) drawn three ways */
  const ACTIONS = '[data-slot="top-bar"] button[aria-label="Canvas actions"]'
  const layouts = [
    { width: 1440, pointer: 'mouse', items: '[data-slot="top-bar"] button' },
    { width: 760, pointer: 'mouse', items: '[role="menuitem"]' },
    { width: 390, pointer: 'touch', items: '[role="dialog"] button' },
  ] as const
  const shownActions = (page: Page, items: string) =>
    page.$$eval(items, (els) =>
      els
        .map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '')
        .map((name) => name.replace(/^Present .*/, 'Present'))
        .filter((name) => /^(Import|Export|Share|Present)$/.test(name)),
    )

  it.each(layouts)('offers the same canvas actions at $width px with a $pointer', async ({ width, pointer, items }) => {
    const page = await pages.open()
    await resize(page, width, pointer)
    await openCanvasPage(page, [board])
    if (width < 901) await page.click(ACTIONS)
    await page.waitForSelector(items)
    expect(await shownActions(page, items)).toEqual(['Import', 'Export', 'Share', 'Present'])

    const [exportAction] = await page.$$(`${items}::-p-text(Export)`)
    await exportAction!.click()
    await page.waitForSelector('[role="dialog"] ::-p-text(Export from Doop)')
  })

  it.each(layouts)('leaves Import out for a viewer at $width px with a $pointer', async ({ width, pointer, items }) => {
    const page = await pages.open()
    await resize(page, width, pointer)
    await openCanvasPage(page, [board], '', { role: 'view' })
    if (width < 901) await page.click(ACTIONS)
    await page.waitForSelector(items)
    expect(await shownActions(page, items)).toEqual(['Export', 'Share', 'Present'])
  })
})
