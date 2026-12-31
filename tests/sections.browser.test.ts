import { beforeEach, describe, expect, it } from 'vitest'
import type { KeyInput, Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import type { CanvasSection } from '../shared/types'
import { pagePerTest, waitForFrameZoom } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('canvas sections', () => {
  const pages = pagePerTest()
  let page: Page
  const title = '[data-section-title]'
  const box = '[data-section]'
  const screens = '[data-frame-box]'
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(6000)
    await page.setViewport({ width: 1500, height: 940 })
    const frames = ['Email', 'Verification', 'Welcome'].map((name, i) =>
      canvasFrame({ id: name, name, x: 200 * i, y: 0, width: 160, height: 240 }),
    )
    await openCanvasPage(page, frames, '', { pages: [{ id: 'p', name: 'App' }] })
    await waitForFrameZoom(page, frames.length)
  })

  const rect = (selector: string) => page.$eval(selector, (el) => el.getBoundingClientRect().toJSON() as DOMRect)
  const positions = () => page.$$eval(screens, (els) => els.map((el) => el.getBoundingClientRect().left))
  const names = () => page.$$eval(title, (els) => els.map((el) => el.textContent))
  const changes = () =>
    page.$$eval('[data-section-change]', (els) =>
      els.map((el) => [
        el.getAttribute('data-section-change'),
        el.getAttribute('data-from-section'),
        el.getAttribute('data-to-section'),
      ]),
    )
  const waitForPreviewToClear = () =>
    page.waitForSelector('[data-section-change], [data-section-child-change], [data-section-drop-target]', {
      hidden: true,
    })
  const entry = { id: 'entry', name: 'Sign in', x: -20, y: -60, width: 200, height: 320 }
  async function setSections(sections: CanvasSection[]) {
    await page.evaluate((sections) => window.canvasPageHarness.setPages([{ id: 'p', name: 'App', sections }]), sections)
    await page.waitForSelector(title)
  }
  async function zoomTo(percent: number, section: CanvasSection) {
    await page.click('button[aria-label="Zoom level"]')
    await page.locator('input[aria-label="Zoom level"]').fill(String(percent))
    await page.keyboard.press('Enter')
    const width = async () => (await rect(`[data-section="${section.id}"]`)).width
    await expect.poll(width).toBeCloseTo((section.width * percent) / 100, 0)
    await waitForFrameZoom(page, 3)
  }
  async function drag(x: number, y: number, dx: number, dy: number, cancel = false) {
    const before = cancel ? await positions() : null
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 5 })
    if (before) {
      await expect.poll(positions).not.toEqual(before)
      await page.keyboard.press('Escape')
    }
    await page.mouse.up()
  }
  async function dragTitle(dx: number, cancel = false) {
    const r = await rect(title)
    await drag(r.left + 20, r.top + 12, dx, 0, cancel)
  }
  async function shortcut(key: KeyInput, modifier: 'Shift' | 'Meta' = 'Shift') {
    await page.keyboard.down(modifier)
    await page.keyboard.press(key)
    await page.keyboard.up(modifier)
  }

  it('draws around two frames, renames, repeatedly moves only the contents, cancels and undoes a group drag', async () => {
    const first = await rect(screens)
    const lefts = await positions()
    await shortcut('s')
    await page.waitForSelector('[data-drawing-hint]')
    await drag(first.x - 20, first.y - 40, lefts[1]! - first.x + first.width + 40, first.height + 60)
    await page.waitForSelector(title)
    expect(await names()).toEqual(['Section 1'])
    await page.click(title, { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Rename section)').click()
    await page.waitForSelector('input[aria-label="Rename section"]:focus')
    await page.keyboard.type('Sign in')
    await page.keyboard.press('Enter')
    await expect.poll(names).toEqual(['Sign in'])
    const from = await rect(box)
    for (const offset of [-40, -80]) {
      await dragTitle(-40)
      await expect.poll(async () => (await rect(box)).left - from.left).toBeCloseTo(offset, 0)
    }
    const after = await positions()
    expect(after[0]! - lefts[0]!).toBeCloseTo(-80, 0)
    expect(after[1]! - lefts[1]!).toBeCloseTo(-80, 0)
    expect(after[2]).toBe(lefts[2])
    await dragTitle(95, true)
    expect(await positions()).toEqual(after)
    await shortcut('z', 'Meta')
    await expect.poll(async () => (await rect(box)).left - from.left).toBeCloseTo(-40, 0)
    expect((await positions())[1]! - lefts[1]!).toBeCloseTo(-40, 0)
    await page.click(title)
    const before = await positions()
    await page.keyboard.press('Backspace')
    await expect.poll(names).toEqual([])
    expect(await positions()).toEqual(before)
    await shortcut('z', 'Meta')
    await expect.poll(names).toEqual(['Sign in'])
  })

  it('wraps selected frames from the frame menu and resizes without scaling them', async () => {
    await shortcut('a', 'Meta')
    await page.click('[data-frame-title]', { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Wrap in new section)').click()
    await page.waitForSelector(title)
    await waitForFrameZoom(page, 3)
    const frames = await positions()
    const before = await rect(box)
    const frameWidth = (await rect(screens)).width
    expect(before.left).toBeLessThan(frames[0]!)
    expect(before.right).toBeGreaterThan(frames[2]! + frameWidth)
    const corner = await rect('[data-section] [data-frame-resize-handle="se"]')
    await drag(corner.x + 7, corner.y + 7, 50, 50)
    expect((await rect(box)).width - before.width).toBeCloseTo(50, 0)
    expect(await positions()).toEqual(frames)
    expect((await rect(screens)).width).toBe(frameWidth)
    const resized = await rect('[data-section] [data-frame-resize-handle="se"]')
    await page.mouse.click(resized.x + 7, resized.y + 7, { count: 2 })
    await expect.poll(async () => (await rect(box)).width).toBeCloseTo(before.width, 0)
  })

  it('previews a nested frame moving or copying into its parent, leaving and returning before Escape', async () => {
    const flow = { id: 'flow', name: 'Onboarding', x: -40, y: -100, width: 420, height: 400, borderRadius: 32 }
    await setSections([entry, flow])
    await zoomTo(75, flow)
    const before = await positions()
    const label = await rect('[data-frame-title]')
    const width = (await rect(screens)).width
    const x = label.left + 8
    const y = label.top + label.height / 2
    const move = (dx: number) => page.mouse.move(x + dx, y, { steps: 4 })
    await page.mouse.move(x, y)
    await page.mouse.down()
    await move(width / 2)
    await expect.poll(changes).toEqual([['Email', 'entry', 'flow']])
    const target = '[data-section-drop-target="flow"]'
    await page.waitForSelector(target)
    expect(await page.$eval(target, (el) => getComputedStyle(el).borderTopLeftRadius)).toBe('24px')
    await page.keyboard.down('Alt')
    await expect.poll(changes).toEqual([['Email', null, 'flow']])
    expect(await page.$eval('[data-section-change] [data-slot=badge]', (el) => el.textContent)).toContain('Onboarding')
    await page.keyboard.up('Alt')
    await move(width * 1.5)
    await expect.poll(changes).toEqual([['Email', 'entry', null]])
    expect(await page.$eval('[data-section-change] [data-slot=badge]', (el) => el.textContent)).toContain('Sign in')
    await page.waitForSelector('[data-section-drop-target]', { hidden: true })
    await move(0)
    await waitForPreviewToClear()
    await move(width / 2)
    await expect.poll(changes).toEqual([['Email', 'entry', 'flow']])
    await page.keyboard.press('Escape')
    await waitForPreviewToClear()
    await page.mouse.up()
    await expect.poll(positions).toEqual(before)
  })

  it('previews only frames gained or lost as a section resizes and clears the cue on release', async () => {
    await setSections([entry])
    await page.click(title)
    const corner = await rect('[data-section] [data-frame-resize-handle="se"]')
    const x = corner.x + 7
    const y = corner.y + 7
    const width = (await rect(box)).width
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + width, y, { steps: 4 })
    await expect.poll(changes).toEqual([['Verification', null, 'entry']])
    await page.mouse.move(x - width / 3, y, { steps: 4 })
    await expect.poll(changes).toEqual([['Email', 'entry', null]])
    await page.mouse.up()
    await waitForPreviewToClear()
    expect((await rect(box)).width).toBeLessThan(width)
  })

  it('marks a detached branch once and ignores an unrelated peer move during the resize', async () => {
    await setSections([entry, { id: 'flow', name: 'Onboarding', x: -40, y: -100, width: 420, height: 400 }])
    await page.click('[data-section-title="flow"]')
    const corner = await rect('[data-section] [data-frame-resize-handle="se"]')
    const width = (await rect('[data-section="entry"]')).width
    await page.mouse.move(corner.x + 7, corner.y + 7)
    await page.mouse.down()
    await page.mouse.move(corner.x + 7 - width * 1.1, corner.y + 7, { steps: 4 })
    await page.waitForSelector('[data-section-child-change="entry"][data-from-section="flow"]')
    await page.evaluate(() => window.canvasPageHarness.patchFrame('Welcome', { x: 0 }))
    await expect.poll(changes).toEqual([['Verification', 'flow', null]])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await waitForPreviewToClear()

    const title = await rect('[data-section-title="entry"]')
    await page.mouse.move(title.x + 5, title.y + 5)
    await page.mouse.down()
    await page.mouse.move(title.x - width / 2, title.y + 5, { steps: 4 })
    await page.waitForSelector('[data-section-child-change="entry"][data-from-section="flow"]')
    expect(await changes()).toEqual([])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await waitForPreviewToClear()
  })

  it('previews an inspector drag with its frames and cancels or undoes the whole change', async () => {
    await shortcut('a', 'Meta')
    await page.click('[data-frame-title]', { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Wrap in new section)').click()
    const handle = await rect('[data-field]:has(input[aria-label="X position"]) [data-scrub]')
    const before = await positions()
    const start = (await rect(box)).left
    await page.mouse.move(handle.x + 4, handle.y + 4)
    await page.mouse.down()
    await page.keyboard.down('Shift')
    await page.mouse.move(handle.x + 94, handle.y + 4, { steps: 5 })
    await page.keyboard.up('Shift')
    expect((await rect(box)).left).toBeGreaterThan(start + (await rect(box)).width)
    const select = await page.waitForSelector('button::-p-text(Select frames)')
    expect(await select?.evaluate((el) => el.textContent)).toContain('(3)')
    await page.keyboard.press('Escape')
    await page.mouse.up()
    expect(await positions()).toEqual(before)
    expect((await rect(box)).left).toBe(start)
    await drag(handle.x + 4, handle.y + 4, 25, 0)
    const delta = (await rect(box)).left - start
    expect(delta).toBeGreaterThan(0)
    expect((await positions())[0]! - before[0]!).toBeCloseTo(delta, 0)
    await shortcut('z', 'Meta')
    await expect.poll(positions).toEqual(before)
    expect((await rect(box)).left).toBe(start)
  })

  it('keeps a tight stack of titles reachable and walks up one parent at a time', async () => {
    await page.evaluate(() =>
      window.canvasPageHarness.setPages([
        {
          id: 'p',
          name: 'App',
          sections: [
            { id: 'leaf', name: 'Enter email', x: -20, y: -50, width: 200, height: 320 },
            { id: 'middle', name: 'Verify identity', x: -28, y: -56, width: 390, height: 340 },
            { id: 'outer', name: 'Sign up', x: -35, y: -64, width: 620, height: 360, fillOpacity: 100 },
          ],
        },
      ]),
    )
    const selected = () =>
      page.$$eval('[data-section-title][aria-pressed=true]', (els) => els.map((el) => el.textContent))
    await page.waitForSelector(title)
    for (let i = 0; i < 6; i++) await shortcut('-', 'Meta')
    await expect.poll(async () => (await rect('[data-section="outer"]')).width).toBeLessThan(230)
    await waitForFrameZoom(page, 3)
    const leaf = '[data-section-title="leaf"]'
    await page.click(leaf)
    await page.waitForSelector('button::-p-text(Inside Verify identity)')
    await page.focus('[data-section-title="middle"]')
    await page.keyboard.press('Delete')
    expect(await selected()).toEqual(['Enter email'])
    await page.focus(leaf)
    const control = (id: string) => rect(`[data-section-controls]:has([data-section-title="${id}"])`)
    const middle = await control('middle')
    expect((await control('outer')).bottom).toBeLessThan(middle.top)
    expect(middle.bottom).toBeLessThan((await control('leaf')).top)
    await dragTitle(25, true)
    expect(await selected()).toEqual(['Enter email'])
    await page.keyboard.press('Escape')
    await expect.poll(selected).toEqual(['Verify identity'])
    await page.waitForSelector('[aria-label="Section properties"] button[title="Enter email"]')
    await page.click('[aria-label="Section options"]')
    await page.waitForSelector('[role="menu"]')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="menu"]', { hidden: true })
    expect(await selected()).toEqual(['Verify identity'])
    await page.click('[aria-label="Section options"]')
    await page.locator('[role="menuitem"]::-p-text(Select parent section)').click()
    await expect.poll(selected).toEqual(['Sign up'])
    await page.keyboard.press('Escape')
    await expect.poll(selected).toEqual([])
  })

  it('applies a section frame action to direct and nested frames together, leaving adjacent screens alone', async () => {
    const flow = { id: 'outer', name: 'Flow', x: -60, y: -125, width: 440, height: 450 }
    await setSections([flow, entry])
    await zoomTo(100, entry)
    const locks = () => page.$$eval(screens, (els) => els.map((el) => el.hasAttribute('data-frame-locked')))
    await page.click('[data-section-title="outer"]', { button: 'right' })
    await page.locator('[role="menuitem"]::-p-text(Frame actions)').hover()
    await page.locator('[role="menuitem"]::-p-text(Lock 2 frames)').click()
    await expect.poll(locks).toEqual([true, true, false])
    await shortcut('z', 'Meta')
    await expect.poll(locks).toEqual([false, false, false])
  })

  it('outlines the parent receiving the first of two dragged sections', async () => {
    const other = { ...entry, id: 'other', name: 'Other', x: 380 }
    const flow = { id: 'flow', name: 'Flow', x: 170, y: -105, width: 235, height: 405 }
    await setSections([entry, flow, other])
    await zoomTo(100, entry)
    await page.click('[data-section-title="entry"]')
    await page.keyboard.down('Shift')
    await page.click('[data-section-title="other"]')
    await page.keyboard.up('Shift')
    const handle = await rect('[data-section-title="entry"]')
    await page.mouse.move(handle.x + 12, handle.y + 10)
    await page.mouse.down()
    await page.mouse.move(handle.x + 222, handle.y + 10, { steps: 4 })
    await page.waitForSelector('[data-section-child-change="entry"][data-to-section="flow"]')
    expect(
      await page.$$eval('[data-section][data-section-drop-target]', (els) =>
        els.map((el) => el.getAttribute('data-section')),
      ),
    ).toEqual(['flow'])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await waitForPreviewToClear()
  })

  it('moves a selection once per branch and restores all originals when an Alt copy is cancelled', async () => {
    const outer = { id: 'outer', name: 'Flow', x: -60, y: -130, width: 250, height: 420 }
    const sibling = { ...entry, id: 'other', name: 'Other', x: 180 }
    await setSections([outer, entry, sibling])
    await zoomTo(100, entry)
    await page.click('[data-section-title="outer"]')
    await page.keyboard.down('Shift')
    await page.click('[data-section-title="entry"]')
    await page.click('[data-section-title="other"]')
    await page.keyboard.up('Shift')
    const picked = () => page.$$eval('[data-section-title][aria-pressed=true]', (els) => els.length)
    await expect.poll(picked).toBe(3)
    const before = await positions()
    await dragTitle(-48)
    const lefts = [before[0]! - 48, before[1]! - 48, before[2]]
    await expect.poll(positions).toEqual(lefts)
    expect(await picked()).toBe(3)
    const handle = await rect(title)
    await page.mouse.move(handle.left + 16, handle.top + 10)
    await page.mouse.down()
    await page.mouse.move(handle.left - 35, handle.top + 10)
    await expect.poll(positions).not.toEqual(lefts)
    expect(await page.$('[data-section][data-section-drop-target]')).toBeNull()
    await page.keyboard.down('Alt')
    await page.waitForSelector('[data-section-copy]')
    await expect.poll(positions).toEqual(lefts)
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await page.waitForSelector('[data-section-copy]', { hidden: true })
    expect(await positions()).toEqual(lefts)
    expect(await names()).toEqual(['Flow', 'Sign in', 'Other'])
    await shortcut('z', 'Meta')
    await expect.poll(positions).toEqual(before)
  })

  it('limits export to the selected branch and never falls back to the page for an empty section', async () => {
    const outer = { id: 'outer', name: 'Flow', x: -50, y: -110, width: 460, height: 410 }
    const empty = { id: 'empty', name: 'Empty', x: 412, y: 270, width: 130, height: 80 }
    await setSections([outer, entry, empty])
    async function open(id: string) {
      await page.click(`[data-section-title="${id}"]`)
      await page.keyboard.down('Meta')
      await shortcut('e')
      await page.keyboard.up('Meta')
    }
    for (const [id, expected] of [
      ['entry', ['Email']],
      ['outer', ['Email', 'Verification']],
    ] as const) {
      await open(id)
      await page.locator('button::-p-text(PDF document)').click()
      const rows = '[aria-label="Frames to export"] label'
      await page.waitForSelector(rows)
      expect(await page.$$eval(rows, (els) => els.map((e) => e.querySelector('.truncate')?.textContent))).toEqual(
        expected,
      )
      await page.keyboard.press('Escape')
      await page.waitForSelector('[role=dialog]', { hidden: true })
    }
    await open('empty')
    await page.waitForSelector('::-p-text(No frames to export)')
    expect(await page.$('[role=dialog]')).toBeNull()
  })

  it('pans a title offscreen with its corner while the bottom of the section is still visible', async () => {
    await setSections([entry])
    const before = await rect(box)
    await page.mouse.move(750, 720)
    await page.mouse.wheel({ deltaX: before.left - 500, deltaY: before.bottom - 120 })
    await expect.poll(async () => (await rect(box)).bottom).toBeCloseTo(120, 0)
    const label = await rect(title)
    expect(label.left).toBeCloseTo(500, 0)
    expect(label.bottom).toBeLessThan(0)
    await page.mouse.click(550, 120)
    await page.waitForSelector('[data-section-title][aria-pressed="true"]')
    expect((await rect(box)).bottom).toBeCloseTo(120, 0)
    await page.mouse.wheel({ deltaX: 520, deltaY: 0 })
    await expect.poll(async () => (await rect(box)).left).toBeCloseTo(-20, 0)
    expect((await rect(title)).left).toBeCloseTo(-20, 0)
    await page.keyboard.press('F2')
    const input = '[data-section-name]:focus'
    await page.waitForSelector(input)
    expect((await rect(input)).top).toBeGreaterThan(0)
    await page.keyboard.type('Access')
    await page.mouse.wheel({ deltaY: 940 })
    await expect.poll(names).toEqual(['Access'])
    await page.keyboard.press('F2')
    await page.waitForSelector(input)
    expect((await rect(input)).top).toBeGreaterThan(0)
    await page.keyboard.type('Discard')
    await page.keyboard.press('Escape')
    await expect.poll(names).toEqual(['Access'])
    await page.keyboard.press('Delete')
    await expect.poll(names).toEqual([])
  })

  it('snaps a nested branch to a sibling without snapping to its own moving contents', async () => {
    const outer = { id: 'outer', name: 'Flow', x: -110, y: -140, width: 850, height: 540 }
    const inner = { id: 'inner', name: 'Email', x: -14, y: -54, width: 186, height: 312 }
    const sibling = { id: 'next', name: 'Done', x: 335, y: -43, width: 276, height: 390 }
    await setSections([outer, entry, inner, sibling])
    await zoomTo(100, entry)
    const title = await rect('[data-section-title="entry"]')
    const start = await rect('[data-section="entry"]')
    const before = await positions()
    const x = title.left + 20
    const y = title.top + 12
    const offset = async () => {
      const r = await rect('[data-section="entry"]')
      return [r.left - start.left, r.top - start.top]
    }
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 5, y)
    await expect.poll(offset).toEqual([5, 0])
    expect(await page.$('[data-snap-guide]')).toBeNull()

    await page.mouse.move(x + 151, y + 14, { steps: 4 })
    await expect.poll(offset).toEqual([155, 17])
    expect(await page.$$('[data-snap-guide]')).toHaveLength(2)
    await page.keyboard.down('Shift')
    await expect.poll(offset).toEqual([155, 0])
    expect(await page.$$('[data-snap-guide]')).toHaveLength(1)
    await page.keyboard.up('Shift')
    await page.keyboard.down('Control')
    await expect.poll(offset).toEqual([151, 14])
    expect(await page.$('[data-snap-guide]')).toBeNull()
    await page.keyboard.up('Control')
    await expect.poll(offset).toEqual([155, 17])
    await page.mouse.up()
    await page.waitForSelector('[data-snap-guide]', { hidden: true })
    expect((await rect('[data-section="inner"]')).left - start.left).toBe(161)
    expect(await positions()).toEqual([before[0]! + 155, before[1], before[2]])
    await shortcut('z', 'Meta')
    await expect.poll(positions).toEqual(before)
    expect(await offset()).toEqual([0, 0])
  })

  it('aligns a frame to a section, then resizes the section to the next frame at half zoom', async () => {
    await setSections([entry])
    await zoomTo(50, entry)
    const label = await rect('[data-frame-title]')
    const section = await rect(box)
    await drag(label.left + 8, label.top + 8, -16, 0)
    await expect.poll(async () => (await rect(screens)).left).toBeCloseTo(section.left, 0)
    await page.click(title)
    const edge = await rect('[data-section] [data-frame-resize-handle="e"]')
    const x = edge.left + edge.width / 2
    const y = edge.top + edge.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 84, y, { steps: 4 })
    await page.waitForSelector('[data-snap-guide]')
    const right = async () => (await rect(box)).right
    await expect.poll(right).toBeCloseTo(section.right + 90, 0)
    await page.keyboard.down('Control')
    await expect.poll(right).toBeCloseTo(section.right + 84, 0)
    await page.keyboard.up('Control')
    await page.mouse.up()
    await page.waitForSelector('[data-snap-guide]', { hidden: true })
    expect(await right()).toBeCloseTo(section.right + 90, 0)
  })

  it('snaps a nested section between siblings and shows both matching gaps until Ctrl is held', async () => {
    const parent = { id: 'row', name: 'Row', x: -80, y: -150, width: 720, height: 480 }
    const left = { ...entry, width: 190 }
    const middle = { ...left, id: 'middle', name: 'Code', x: 155 }
    const right = { ...left, id: 'right', name: 'Done', x: 400 }
    await setSections([parent, left, middle, right])
    await zoomTo(100, left)
    const label = await rect('[data-section-title="middle"]')
    const before = await rect('[data-section="middle"]')
    const x = label.left + 12
    const y = label.top + 12
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 37, y, { steps: 4 })
    const gaps = () => page.$$eval('[data-spacing-guide="h"]', (els) => els.map((e) => e.textContent))
    await expect.poll(gaps).toEqual(['20', '20'])
    expect((await rect('[data-section="middle"]')).left - before.left).toBe(35)
    await page.keyboard.down('Control')
    await expect.poll(gaps).toEqual([])
    await page.keyboard.up('Control')
    await page.mouse.up()
    await expect.poll(gaps).toEqual([])
  })

  it('draws a section in reverse with both corners snapped to frame edges', async () => {
    const first = await rect(screens)
    const lefts = await positions()
    const right = lefts[1]! + first.width
    await shortcut('s')
    await page.waitForSelector('[data-drawing-hint]')
    await page.mouse.move(right + 4, first.bottom + 3)
    await page.mouse.down()
    await page.mouse.move(first.left - 6, first.top - 5, { steps: 4 })
    await page.waitForSelector('[data-snap-guide]')
    await page.mouse.up()
    await page.waitForSelector(box)
    await page.waitForSelector('[data-snap-guide]', { hidden: true })
    const section = await rect(box)
    expect([section.left, section.top, section.right, section.bottom]).toEqual([
      first.left,
      first.top,
      right,
      first.bottom,
    ])
  })

  it('keeps a narrow section open across a snap line', async () => {
    const first = await rect(screens)
    await shortcut('s')
    await page.waitForSelector('[data-drawing-hint]')
    await drag(first.left - 6, first.top + 30, 12, 70)
    await page.waitForSelector(box)
    const section = await rect(box)
    expect(section.left).toBeLessThan(first.left - 4)
    expect(section.right).toBeGreaterThan(first.left + 4)
  })

  it('keeps section names, controls and inline edits legible as the fill changes', async () => {
    const colors = () =>
      page.$eval('[data-section-controls]', (el) => ({
        fill: getComputedStyle(el).backgroundColor,
        ink: [...el.querySelectorAll('button, input')].map((node) => getComputedStyle(node).color),
      }))
    const white = 'rgb(255, 255, 255)'
    const black = 'rgb(0, 0, 0)'
    await setSections([{ ...entry, color: '#172f2e', fillOpacity: 16 }])
    expect(await colors()).toEqual({ fill: 'rgb(23, 47, 46)', ink: [white] })
    await page.click(title)
    await expect.poll(colors).toEqual({ fill: 'rgb(23, 47, 46)', ink: [white, white] })
    await page.keyboard.press('F2')
    await page.waitForSelector('[data-section-name]')
    expect((await colors()).ink).toEqual([white])
    await page.keyboard.press('Escape')
    await setSections([{ ...entry, color: '#ffcb9a' }])
    await expect.poll(colors).toEqual({ fill: 'rgb(255, 203, 154)', ink: [black, black] })
  })

  it('scales corners with the section and hides only frame names below quarter scale', async () => {
    await setSections([{ ...entry, x: 180, borderRadius: 32 }])
    const height = (await rect(title)).height
    for (const percent of [24, 25, 200]) {
      await zoomTo(percent, entry)
      const radius = await page.$eval('[data-section]', (el) => getComputedStyle(el).borderTopLeftRadius)
      expect(radius).toBe('32px')
      expect((await rect(title)).height).toBe(height)
      expect((await rect('[data-frame-title]')).height > 0).toBe(percent >= 25)
    }
  })

  it('keeps a rename field clear of the side panel when a neighbour pushes it left', async () => {
    const first = { ...entry, name: 'A', x: -15, width: 80 }
    await setSections([first, { ...first, id: 'other', name: 'B', x: 80 }])
    await page.click('[data-section-title=entry]')
    const edge = (await rect('[aria-label="Canvas tools"]')).right
    await page.evaluate((dx) => window.canvasPageHarness.pan(dx), (await rect(box)).left - edge - 35)
    await page.keyboard.press('F2')
    const input = '[data-section-name]:focus'
    await page.waitForSelector(input)
    await expect
      .poll(async () => (await rect(input)).right < (await rect('[data-section-title=other]')).left)
      .toBe(true)
    expect((await rect(input)).left).toBeGreaterThan(edge)
  })

  it('keeps the focused name above the keyboard when the visual viewport shrinks', async () => {
    await setSections([{ ...entry, x: 180, y: 195 }])
    await page.click(title)
    await page.keyboard.press('F2')
    const input = '[data-section-name]:focus'
    await page.waitForSelector(input)
    const before = await rect(input)
    const cdp = await page.createCDPSession()
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
    const bottom = await page.evaluate(() => visualViewport!.offsetTop + visualViewport!.height)
    expect(before.bottom).toBeGreaterThan(bottom)
    await expect.poll(async () => (await rect(input)).bottom).toBeLessThan(bottom)
  })

  it('keeps neighbouring flow names legible and separate when zoomed out', async () => {
    await page.evaluate(() =>
      window.canvasPageHarness.setPages([
        {
          id: 'p',
          name: 'App',
          sections: [
            { id: 'first', name: 'Explore destinations', x: -20, y: -60, width: 360, height: 400 },
            { id: 'second', name: 'Book a trip', x: 380, y: -60, width: 230, height: 400 },
          ],
        },
      ]),
    )
    await page.waitForSelector(title)
    const height = (await rect(title)).height
    for (let i = 0; i < 6; i++) await shortcut('-', 'Meta')
    await expect.poll(async () => (await rect(box)).width).toBeLessThan(135)
    const first = await rect(title)
    expect(first.height).toBe(height)
    expect(first.right).toBeLessThan((await rect('[data-section-title="second"]')).left)
    expect(await names()).toEqual(['Explore destinations', 'Book a trip'])
  })
})
