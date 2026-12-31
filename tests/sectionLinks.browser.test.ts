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
