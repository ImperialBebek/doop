import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('desktop canvas tools', () => {
  const pages = pagePerTest()
  const tools = '[aria-label="Canvas tools"]'
  const shortcuts = '[role="toolbar"][aria-label="Layers panel"]'
  const panel = '[data-slot="panel"]:has([aria-label="Resize Layers panel"])'

  async function openDesktop(layout: string) {
    const page = await pages.open()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluateOnNewDocument((layout) => {
      if (window.top !== window) return
      localStorage.setItem('doop:panel-layout', layout)
      localStorage.setItem('doop:layers-open', '0')
      localStorage.setItem('doop:rulers', '1')
    }, layout)
    await openCanvasPage(page, [canvasFrame({ id: 'one', name: 'One', x: 0, y: 0, width: 160, height: 100 })], '', {
      pages: [{ id: 'home', name: 'Home' }],
    })
    const box = (selector: string) =>
      page.$eval(selector, (el) => {
        const { left, top, right, bottom, width } = el.getBoundingClientRect()
        return { left, top, right, bottom, width }
      })
    return { page, box }
  }

  it.each(['floating', 'docked'])('shares one column with the collapsed panel in %s mode', async (layout) => {
    const { page, box } = await openDesktop(layout)
    const upper = await box(shortcuts)
    const lower = await box(tools)
    expect(upper.left).toBe(lower.left)
    expect(upper.width).toBe(lower.width)
    expect(lower.top - upper.bottom).toBe(layout === 'floating' ? 10 : 0)
    expect(await page.$$(shortcuts + ' button')).toHaveLength(3)
    if (layout === 'docked')
      expect((await box('aside[aria-label="Getting started"]')).left).toBeGreaterThan(lower.right)

    for (const name of ['Components', 'Tokens', 'Layers']) {
      await page.click(`${shortcuts} button[aria-label^="${name}"]`)
      await page.waitForSelector(panel)
      expect(await page.$(shortcuts)).toBeNull()
      expect(await page.$eval(panel + ' [role="tab"][aria-selected="true"]', (el) => el.textContent?.trim())).toBe(name)
      const rail = await box(tools)
      const expanded = await box(panel)
      expect(rail.top).toBe(upper.top)
      expect(expanded.left).toBe(upper.left)
      expect(expanded.top).toBe(rail.top)
      expect(rail.left - expanded.right).toBe(layout === 'floating' ? 12 : 0)
      await page.click('[aria-label="Collapse panel"]')
      await page.waitForSelector(shortcuts)
      expect(await box(tools)).toEqual(lower)
    }

    await page.click(shortcuts + ' button[aria-label^="Layers"]')
    const width = (await box(panel)).width
    const toolLeft = (await box(tools)).left
    await page.focus('[aria-label="Resize Layers panel"]')
    await page.keyboard.press('ArrowRight')
    expect((await box(panel)).width).toBe(width + 10)
    expect((await box(tools)).left).toBe(toolLeft + 10)
    await page.click(tools + ' [aria-label="Rectangle"]')
    expect((await box('[data-drawing-hint]')).left).toBeGreaterThan((await box(tools)).right)
    if (layout === 'docked') expect((await box('.stage')).left).toBe((await box(tools)).right)
  })

  it.each(['floating', 'docked'])('keeps the Inspector separate from the Agents tabs in %s mode', async (layout) => {
    const { page, box } = await openDesktop(layout)
    const inspector = '[role="toolbar"]:has(button[aria-label="Page settings"])'
    const tabs = '[role="toolbar"]:has(button[aria-label="Memory"])'
    const closeAgents = 'button[aria-label="Close panel"]'
    const account = '[role="toolbar"][aria-label="Account"]'
    const top = (await box(inspector)).top
    const bottom = (await box(account)).bottom
    await page.click(closeAgents)
    await page.waitForSelector(tabs)
    const upper = await box(inspector)
    const lower = await box(tabs)
    expect(await page.$$(inspector + ' button')).toHaveLength(1)
    expect(await page.$$(tabs + ' button')).toHaveLength(4)
    expect(upper.top).toBe(top)
    expect(upper.left).toBe(lower.left)
    expect(upper.width).toBe(lower.width)
    expect(lower.top - upper.bottom).toBe(layout === 'floating' ? 10 : 0)
    expect((await box(account)).bottom).toBe(bottom)

    await page.click('button[aria-label="Page settings"]')
    await page.waitForSelector('input[aria-label="Background"]')
    expect(await page.$(inspector)).toBeNull()
    expect((await box(tabs)).top).toBe(top)
    await page.click('[data-slot="panel"]:has(input[aria-label="Background"]) button[aria-label="Close"]')
    await page.waitForSelector(inspector)
    expect(await box(tabs)).toEqual(lower)
    await page.setViewport({ width: 1440, height: 310 })
    await page.focus(account + ' button[aria-label="Account"]')
    expect((await box(account)).bottom).toBeLessThanOrEqual(310)
    await page.click(tabs + ' button[aria-label="Memory"]')
    await page.waitForSelector(closeAgents)
    expect(await page.$(tabs)).toBeNull()
    expect((await box(inspector)).top).toBe(top)
  })

  it('aligns Getting started under the floating tools whenever it fits', async () => {
    const { page, box } = await openDesktop('floating')
    const card = 'aside[aria-label="Getting started"]'
    const stacked = await box(tools)
    expect((await box(card)).left).toBe(stacked.left)
    await page.setViewport({ width: 1440, height: 670 })
    await expect.poll(async () => (await box(card)).left).toBeGreaterThan(stacked.right)
    await page.click(shortcuts + ' button[aria-label^="Layers"]')
    await page.waitForSelector(panel)
    const expanded = await box(tools)
    await expect.poll(async () => (await box(card)).left).toBe(expanded.left)
    expect((await box(card)).top - expanded.bottom).toBeGreaterThanOrEqual(10)
    await page.setViewport({ width: 1440, height: 500 })
    await expect.poll(async () => (await box(card)).left).toBeGreaterThan(expanded.right)
  })

  it.each([400, 410, 521])('keeps both floating rails reachable below a 40px banner at %ipx', async (height) => {
    const { page, box } = await openDesktop('floating')
    await page.click('button[aria-label="Close panel"]')
    await page.evaluate(() => document.documentElement.style.setProperty('--app-inset', '40px'))
    await page.setViewport({ width: 1440, height })
    const account = '[role="toolbar"][aria-label="Account"]'
    const comment = tools + ' [aria-label^="Comment"]'
    await page.focus(account + ' button[aria-label="Account"]')
    expect((await box(account)).bottom).toBeLessThanOrEqual(height - 14)
    await page.focus(comment)
    expect((await box(comment)).bottom).toBeLessThanOrEqual(height - 10)
    await page.click(comment)
    expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('comment')
  })

  it('keeps the bottom tools reachable in a short window and returns keyboard focus to the active shortcut', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1200, height: 410 })
    await page.evaluateOnNewDocument(() => {
      if (window.top !== window) return
      localStorage.clear()
      localStorage.setItem('doop:layers-open', '0')
    })
    await openCanvasPage(page, [canvasFrame({ id: 'one', name: 'One', x: 0, y: 0, width: 160, height: 100 })])
    await page.click(tools + ' [aria-label^="Comment"]')
    expect(await page.evaluate(() => window.canvasPageHarness.tool())).toBe('comment')
    await page.focus(shortcuts + ' [aria-label^="Layers"]')
    await page.keyboard.press('Enter')
    await page.waitForSelector(panel + ' [role="tab"]:focus')
    await page.keyboard.press('ArrowRight')
    await page.waitForSelector(panel + ' [role="tab"][title="Components"]:focus')
    await page.keyboard.press('Escape')
    await page.waitForSelector(shortcuts + ' [aria-label="Components"]:focus')
    expect(await page.$(panel)).toBeNull()
  })

  it('keeps narrow desktop split panes usable with 1-panel cap, folded actions, and saved wide widths', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluateOnNewDocument(() => {
      if (window.top !== window) return
      localStorage.clear()
      localStorage.setItem('doop:panel-layout', 'docked')
      localStorage.setItem('doop:layers-open', '1')
      localStorage.setItem('doop:canvas-panel-widths', JSON.stringify({ layers: 340, agents: 360 }))
    })
    await openCanvasPage(page, [canvasFrame({ id: 'one', name: 'One', x: 0, y: 0, width: 160, height: 100 })], '', {
      pages: [{ id: 'home', name: 'Home' }],
    })
    const agentsPanel = '[data-slot="panel"]:has([aria-label="Resize Agents panel"])'
    const pagePanel = '[data-slot="panel"]:has(input[aria-label="Background"])'

    await page.waitForSelector(panel)
    await page.waitForSelector(agentsPanel)

    // Resizing from wide to 760px narrow collapses to at most 1 open panel without mutating saved widths
    await page.setViewport({ width: 760, height: 800 })
    await page.waitForSelector(panel, { hidden: true })
    expect(await page.$(agentsPanel)).not.toBeNull()
    expect(await page.$eval(tools, (el) => el.getAttribute('aria-orientation'))).toBe('vertical')
    expect(await page.$eval('.stage', (el) => el.getBoundingClientRect().width)).toBeGreaterThan(250)
    expect(
      await page.evaluate(() => JSON.parse(localStorage.getItem('doop:canvas-panel-widths') ?? '{}') as unknown),
    ).toEqual({
      layers: 340,
      agents: 360,
    })

    // Opening Inspector closes Agents; opening Layers closes Inspector
    await page.click('button[aria-label="Page settings"]')
    await page.waitForSelector(pagePanel)
    expect(await page.$(agentsPanel)).toBeNull()
    expect(await page.$(panel)).toBeNull()

    await page.click(`${shortcuts} button[aria-label^="Layers"]`)
    await page.waitForSelector(panel)
    expect(await page.$(pagePanel)).toBeNull()
    expect(await page.$(agentsPanel)).toBeNull()

    // Folded header ••• menu exposes Export and Present
    await page.click('button[aria-label="Canvas actions"]')
    const menuItems = await page.$$eval('[role="menuitem"]', (els) => els.map((el) => el.textContent?.trim() ?? ''))
    expect(menuItems.some((text) => text.includes('Export'))).toBe(true)
    expect(menuItems.some((text) => text.includes('Present'))).toBe(true)
    await page.keyboard.press('Escape')

    // Exact 900px fine stays narrow desktop; coarse switches to phone
    await page.setViewport({ width: 900, height: 800 })
    await page.waitForFunction(() => innerWidth === 900)
    await page.waitForSelector('button[aria-label="Canvas actions"]')
    expect(await page.$eval(tools, (el) => el.getAttribute('aria-orientation'))).toBe('vertical')
    await page.setViewport({ width: 900, height: 800, isMobile: true, hasTouch: true })
    await page.waitForSelector(`${tools}[aria-orientation="horizontal"]`)

    // Returning to wide restores the saved 340px Layers width
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector(panel)
    expect(await page.$eval(panel, (el) => Math.round(el.getBoundingClientRect().width))).toBe(340)
  })
})
