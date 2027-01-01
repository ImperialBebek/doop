import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest, waitForFrameZoom } from './browser'
import { canvasFrame, openCanvasPage, showCanvasPage } from './canvasPageFixture'

const flow = { id: 'flow', name: 'Flow', x: 0, y: 0, width: 820, height: 520 }
const checkout = { id: 'checkout', name: 'Checkout', x: 50, y: 85, width: 310, height: 380 }
const complete = { ...checkout, id: 'done', name: 'Done', x: 430 }
const screen = canvasFrame({ id: 'screen', name: 'Card', x: 110, y: 151, width: 160, height: 230 })
const main = { id: 'main', name: 'Main', sections: [flow, checkout, complete] }

describe.skipIf(!findBrowserPath())('section navigation', { timeout: 25_000 }, () => {
  const pages = pagePerTest({ permissions: ['clipboard-read', 'clipboard-sanitized-write'] })
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(6000)
    await page.setViewport({ width: 1540, height: 940 })
  })
  const active = () =>
    page.$$eval('[data-section-link][aria-pressed=true]', (rows) => rows.map((row) => row.textContent))
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
  const row = '[data-section-link="checkout"]'

  async function shortcut(key: 'd' | 'z', count: number, redo = false) {
    const saved = page.waitForResponse(
      (response) => response.url().endsWith('/sections') && response.request().method() === 'PUT',
    )
    await page.keyboard.down('Meta')
    if (redo) await page.keyboard.down('Shift')
    await page.keyboard.press(key)
    if (redo) await page.keyboard.up('Shift')
    await page.keyboard.up('Meta')
    await (await saved).text()
    await page.evaluate(() => new Promise(requestAnimationFrame))
    await expect.poll(() => page.$$eval('[data-section]', (items) => items.length)).toBe(count)
  }

  it('retraces automatic reveals on undo and redo and respects a subsequent pan', async () => {
    await openCanvasPage(page, [], '', { pages: [{ ...main, sections: [flow] }] })
    await page.locator('[data-section-title=flow]').click()
    const left = () => page.$eval('[data-section=flow]', (el) => el.getBoundingClientRect().left)
    const start = await left()
    for (let count = 2; count <= 5; count++) await shortcut('d', count)
    await expect.poll(left).toBeLessThan(-820)
    for (let count = 4; count >= 1; count--) await shortcut('z', count)
    await expect.poll(left).toBeCloseTo(start)
    await shortcut('z', 2, true)
    await expect.poll(left).toBeLessThan(start)
    const before = await left()
    await page.mouse.move(750, 500)
    await page.mouse.wheel({ deltaX: 100 })
    await expect.poll(left).toBeLessThan(before)
    const panned = await left()
    await shortcut('z', 1)
    expect(await left()).toBeCloseTo(panned)
  })

  it('keeps section shortcuts inside the picker and undoes CSS color and alpha together', async () => {
    const original = { ...checkout, color: '#29b1cc', fillOpacity: 37 }
    await openCanvasPage(page, [screen], '', { pages: [{ ...main, sections: [flow, original] }] })
    const title = '[data-section-title=checkout]'
    await page.locator(title).click()
    const left = () => page.$eval('[data-section=checkout]', (el) => el.getBoundingClientRect().left)
    const before = await left()
    const value = (label: string) =>
      page.$eval('input[aria-label="' + label + '"]', (el) => (el as HTMLInputElement).value)
    await page.locator('[aria-label="Pick fill color"]').click()
    await page.locator('[aria-label="Color format"]').click()
    await page.locator('[role=option]::-p-text(CSS)').click()
    await page.locator('input[aria-label=CSS]').fill('rgb(12 95 190 / 50%)')
    await page.keyboard.press('Enter')
    await expect.poll(() => value('Fill color')).toBe('#0c5fbe')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.react-colorful', { hidden: true })
    expect(await active()).toEqual(['Checkout'])
    expect(await left()).toBeCloseTo(before)
    expect(await value('Fill opacity')).toBe('50')
    await shortcut('z', 2)
    await expect.poll(() => value('Fill color')).toBe(original.color)
    expect(await value('Fill opacity')).toBe('37')
    await page.locator('[aria-label="Pick fill color"]').click()
    await page.locator('input[aria-label=CSS]').fill('rgb(255 0 0 / 0%)')
    await page.keyboard.press('Enter')
    await expect.poll(() => value('Fill opacity')).toBe('0')
    expect(await value('Fill color')).toBe('#ff0000')
  })

  it('keeps translucent bound alpha through custom HSB edits', async () => {
    const tokens = [
      { name: '--brand', type: 'color' as const, value: '#ff000080', order: 0, updatedAt: 0, updatedBy: 'Tester' },
    ]
    await openCanvasPage(page, [screen], '', { pages: [{ ...main, sections: [flow, checkout] }], tokens })
    await page.locator('[data-section-title=checkout]').click()
    await page.locator('[aria-label="Pick fill color"]').click()
    await page.locator('[aria-label="Swatches"] [role=tab]::-p-text(Tokens)').click()
    await page.locator('[aria-label="brand"]').click()
    const opacity = () => page.$eval('input[aria-label="Fill opacity"]', (el) => el.value)
    await expect.poll(opacity).toBe('50')
    await page.locator('[data-token-chip]').click()
    await page.locator('[aria-label="Color picker"] [role=tab]::-p-text(Custom)').click()
    await page.locator('[aria-label="Color format"]').click()
    await page.locator('[role=option]::-p-text(HSB)').click()
    await page.locator('input[aria-label=Brightness]').fill('60')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.$eval('input[aria-label="Fill color"]', (el) => el.value)).toBe('#990000')
    expect(await opacity()).toBe('50')
    await page.keyboard.press('Escape')
    await shortcut('z', 2)
    await page.waitForSelector('[data-token-chip]')
    await page.evaluate((token) => window.canvasPageHarness.setTokens([token], []), {
      ...tokens[0]!,
      value: '#ff000040',
    })
    await expect.poll(opacity).toBe('25')
    await page.evaluate(() => window.canvasPageHarness.setTokens([], []))
    await expect.poll(opacity).toBe('50')
  })

  it('offers the current translucent fill when creating a token from a bound section', async () => {
    const tokens = [
      { name: '--sky', type: 'color' as const, value: '#11223380', order: 0, updatedAt: 0, updatedBy: 'Tester' },
    ]
    const styled = { ...checkout, color: '#112233', colorToken: '--sky' }
    await openCanvasPage(page, [screen], '', { pages: [{ ...main, sections: [flow, styled] }], tokens })
    await page.locator('[data-section-title=checkout]').click()
    await page.locator('[data-token-chip]').click()
    await page.locator('[aria-label="Create a token from this value"]').click()
    await expect.poll(() => page.$eval('input[aria-label="Value"]', (el) => el.value)).toBe('#11223380')
  })

  it('lists active section colors, applies a translucent page swatch and follows a library binding', async () => {
    const styled = { ...checkout, color: '#29b1cc', fillOpacity: 37, stroke: '#75ade1' }
    const other = { id: 'other', name: 'Other', sections: [{ ...complete, color: '#815533' }] }
    const brand = {
      name: '--brand',
      type: 'color' as const,
      value: '#123456',
      order: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
    }
    await openCanvasPage(page, [{ ...screen, html: '<body style="color:#fa14b4b3">Card</body>' }], '', {
      pages: [{ ...main, sections: [flow, styled] }, other],
      tokens: [brand],
    })
    await page.locator('[data-section-title=checkout]').click()
    await page.locator('[aria-label="Pick fill color"]').click()
    await page.waitForSelector('[aria-label="#75ADE1"]')
    expect(await page.$('[aria-label="#29B1CC5E"]')).toBeTruthy()
    expect(await page.$('[aria-label^="#815533"]')).toBeNull()
    await page.locator('[aria-label="#FA14B4B3"]').click()
    await expect.poll(() => page.$eval('input[aria-label="Fill opacity"]', (el) => el.value)).toBe('70')
    await page.locator('[aria-label="Color picker"] [role="tab"]::-p-text(Libraries)').click()
    await page.type('[aria-label="Search tokens"]', 'brand')
    await page.locator('[aria-label="Grid view"]').click()
    await page.locator('[aria-label="brand"]').click()
    const paint = () =>
      page.$eval(
        '[data-section-title=checkout]',
        (el) => getComputedStyle(el.closest('[data-section-controls]')!).backgroundColor,
      )
    await expect.poll(paint).toBe('rgb(18, 52, 86)')
    await page.evaluate((token) => window.canvasPageHarness.setTokens([token], []), { ...brand, value: '#aa1100' })
    await expect.poll(paint).toBe('rgb(170, 17, 0)')
  })

  it('opens a copied nested section on its own page and drops the address on a page switch', async () => {
    const other = {
      ...main,
      id: 'other',
      name: 'Variant',
      sections: [...main.sections, { ...flow, id: 'far', name: 'Other flow', x: 25000 }],
    }
    const canvas = { pages: [main, other], role: 'view' as const }
    await openCanvasPage(page, [], '', canvas)
    await page.click('[data-page-id="other"] [aria-expanded]')
    await page.click('[role="group"][aria-label="Variant"] ' + row, { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Copy link to section)').click()
    await expect.poll(clipboard).toContain('/c/c?page=other&section=checkout')
    const url = new URL(await clipboard())
    await showCanvasPage(page, [], url.search, canvas)
    await expect.poll(active).toEqual(['Checkout'])
    await page.waitForSelector('[data-page-id="other"] [aria-current=page]')
    const box = await page.$eval('[data-section=checkout]', (el) => el.getBoundingClientRect().toJSON() as DOMRect)
    expect(box.width).toBeGreaterThan(300)
    expect(box.left).toBeGreaterThan(300)
    expect(box.right).toBeLessThan(1250)
    await page.click('[data-page-id="main"] button:first-of-type')
    await expect.poll(() => page.evaluate(() => location.search)).toBe('')
    await expect.poll(active).toEqual([])
  })

  it('shares a nested prototype destination and plays that branch even when the page starts elsewhere', async () => {
    const outside = { ...screen, id: 'outside', name: 'Outside', x: 510 }
    await openCanvasPage(page, [screen, outside], '', { pages: [{ ...main, startFrameId: 'outside' }] })
    await waitForFrameZoom(page, 2)
    const title = '[data-section-title="checkout"]'
    await page.click(title, { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Copy/Paste as)').hover()
    await page.locator('[role="menuitem"]::-p-text(Copy prototype link)').click()
    await expect.poll(clipboard).toContain('/c/c/proto?page=main&section=checkout')
    await page.waitForSelector('[role=menu]', { hidden: true })
    await page.keyboard.down('Meta')
    await page.keyboard.down('Alt')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Alt')
    await page.keyboard.up('Meta')
    await page.waitForSelector('[data-proto-screen="screen"]')
  })

  it('copies appearance from Pages and applies it from the title menu without changing the destination bounds', async () => {
    const styled = { ...checkout, color: '#519183', borderRadius: 22, padding: 18 }
    await openCanvasPage(page, [screen], '', { pages: [{ ...main, sections: [flow, styled, complete] }] })
    await waitForFrameZoom(page, 1)
    const item = (label: string) => page.locator(`[role=menuitem]::-p-text(${label})`)
    await page.click(row, { button: 'right' })
    await item('Copy/Paste as').hover()
    await item('Copy properties').click()
    await page.locator('[data-section-title=done]').click()
    await page.locator('[aria-label="Section options"]').click()
    await item('Copy/Paste as').click()
    await item('Paste properties').click()
    const style = () =>
      page.$eval('[data-section=done]', (el) => {
        const { left, width, borderRadius } = (el as HTMLElement).style
        return { left, width, borderRadius }
      })
    await expect.poll(style).toEqual({ left: '430px', width: '310px', borderRadius: '22px' })
    await page.keyboard.down('Meta')
    await page.keyboard.press('z')
    await page.keyboard.up('Meta')
    await expect.poll(async () => (await style()).borderRadius).toBe('8px')
  })

  it('keeps frame actions on screen on a phone and offers the nested prototype start as the thumbnail', async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    const receipt = { ...screen, id: 'receipt', name: 'Receipt', x: 490 }
    await openCanvasPage(page, [screen, receipt], '', { pages: [{ ...main, startFrameId: receipt.id }] })
    await page.tap('[data-section-title=flow]')
    await page.tap('button[aria-label="Section options"]')
    await page.locator('[role=menuitem]::-p-text(Frame actions)').click()
    const thumbnail = await page.waitForSelector('[role=menuitem]::-p-text(Use start frame as thumbnail)')
    const rect = await thumbnail!.boundingBox()
    expect(rect!.x).toBeGreaterThanOrEqual(0)
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(390)
    const save = page.waitForRequest((request) => request.url().endsWith('/thumbnail') && request.method() === 'PUT')
    await thumbnail!.tap()
    expect(JSON.parse((await save).postData()!)).toEqual({ frameId: receipt.id })
  })

  it('keeps the title menu read-only for a viewer and lets them play the selected flow', async () => {
    await openCanvasPage(page, [screen], '', { pages: [main], role: 'view' })
    await waitForFrameZoom(page, 1)
    await page.click('[data-section-title=checkout]', { button: 'right' })
    const menu = await page.waitForSelector('[role=menu]')
    const labels = await menu!.evaluate((el) => el.textContent)
    expect(labels).not.toMatch(
      /Duplicate|Paste into section|Frame actions|Align contents|Rename section|Ungroup section/,
    )
    await page.locator('[role="menuitem"]::-p-text(Present from this section)').click()
    await page.waitForSelector('[data-proto-screen="screen"]')
  })

  it('focuses the name during the menu gesture so iOS can open the keyboard', async () => {
    await openCanvasPage(page, [], '', { pages: [main] })
    const title = '[data-section-title=checkout]'
    const options = 'button[aria-label="Section options"]'
    for (const target of [row, title, options]) {
      if (target === options) {
        await page.click(title)
        await page.click(target)
      } else await page.click(target, { button: 'right' })
      const rename = await page.waitForSelector('[role=menuitem]::-p-text(Rename section)')
      const focused = await rename!.evaluate(async (item) => {
        const nextTask = new Promise((resolve) => setTimeout(resolve, 0))
        if (item instanceof HTMLElement) item.click()
        await nextTask
        return document.activeElement?.matches('[data-section-name]')
      })
      expect(focused, target).toBe(true)
      await page.keyboard.press('Escape')
      await page.waitForSelector('[data-section-name]', { hidden: true })
    }
  })

  it('renames in place and toggles multiple selected rows with Shift', async () => {
    await openCanvasPage(page, [], '', { pages: [main] })
    const bounds = () => page.$eval('[data-section=checkout]', (el) => el.getBoundingClientRect().toJSON() as DOMRect)
    const before = await bounds()
    await page.click(row, { count: 2 })
    await page.waitForSelector('[data-slot=pages-panel] [data-section-name]:focus')
    await page.keyboard.type('Payment')
    await page.keyboard.press('Enter')
    await expect.poll(active).toEqual(['Payment'])
    expect(await bounds()).toEqual(before)
    await page.focus(row)
    await page.keyboard.press('F2')
    await page.waitForSelector('[data-slot=pages-panel] [data-section-name]:focus')
    await page.keyboard.type('Discard')
    await page.keyboard.press('Escape')
    await expect.poll(active).toEqual(['Payment'])
    await page.keyboard.down('Shift')
    await page.click('[data-section-link="done"]')
    await expect.poll(active).toEqual(['Payment', 'Done'])
    await page.click(row)
    await page.keyboard.up('Shift')
    await expect.poll(active).toEqual(['Done'])
    expect(await bounds()).toEqual(before)
  })

  it('steps up from a frame and shares only the single selected destination', async () => {
    await openCanvasPage(page, [screen], '', { pages: [main] })
    await page.click('[data-frame-title]')
    await page.keyboard.down('Shift')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Shift')
    await expect.poll(active).toEqual(['Checkout'])
    await page.keyboard.down('Meta')
    await page.keyboard.press('l')
    await page.keyboard.up('Meta')
    await expect.poll(clipboard).toContain('/c/c?page=main&section=checkout')
    await page.keyboard.down('Shift')
    await page.keyboard.press('Enter')
    await page.keyboard.up('Shift')
    await expect.poll(active).toEqual(['Flow'])
    await page.locator('button::-p-text(Share)').click()
    await page.waitForSelector('[role=dialog] label::-p-text(Open link at Flow)')
    await page.locator('[role=dialog] button::-p-text(Copy link)').click()
    await expect.poll(clipboard).toContain('/c/c?page=main&section=flow')
    await page.locator('button::-p-text(Share)').click()
    await page.locator('[role=dialog] label::-p-text(Open link at Flow)').click()
    await page.locator('[role=dialog] button::-p-text(Copy link)').click()
    await expect.poll(clipboard).toBe(new URL('/c/c', page.url()).href)
  })
})
