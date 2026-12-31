import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { handoffDesigns, sectionHandoff } from '../shared/sectionHandoff'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

const designs = handoffDesigns({ tokens: [], themes: [], components: [] })
const flow = { id: 'flow', name: 'Purchase', x: 0, y: 0, width: 810, height: 500 }
const card = { id: 'card', name: 'Payment', x: 60, y: 100, width: 300, height: 360 }
const app = { id: 'app', name: 'App', sections: [flow, card] }
const checkout = canvasFrame({ id: 'checkout', name: 'Credit card', x: 130, y: 170, width: 160, height: 240 })
const owner = {
  approvedBy: 'Ana',
  approvedByUserId: 'u',
  approvedAt: Date.UTC(2026, 11, 28, 9),
  approvedVia: 'Design Assistant',
}
const panel = '[aria-label="Section properties"]'

describe.skipIf(!findBrowserPath())('section handoff', () => {
  const pages = pagePerTest()

  it('shows read-only viewers a nested handoff, individual statuses and live changes to both scopes', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 930 })
    const frames = [
      {
        ...canvasFrame({ id: 'cart', name: 'Cart', x: 440, y: 120, width: 160, height: 240 }),
        hidden: true,
        locked: true,
        approval: { ...owner, approvedFrameUpdatedAt: 0, status: 'ready_for_dev' as const },
      },
      checkout,
    ]
    const sectionHandoffs = app.sections.map((section) => ({
      ...owner,
      sectionId: section.id,
      status: 'ready_for_dev' as const,
      note: 'Review the empty state',
      snapshot: sectionHandoff(app, section, frames, designs).snapshot,
    }))
    await openCanvasPage(page, frames, '', { role: 'view', pages: [{ ...app, sectionHandoffs }] })
    await page.click('[data-section-link=flow]')
    await page.waitForSelector(`${panel} p::-p-text(Ana via Design Assistant)`)
    await page.locator(`${panel} button::-p-text(Frames signed off · 1/2)`).click()
    await page.waitForSelector(`${panel} button[disabled]::-p-text(Cart)`)
    expect(
      await page.$$eval(`${panel} section:first-child button[title]`, (rows) =>
        rows.map((row) => row.getAttribute('title')?.split(' · ')[0]),
      ),
    ).toEqual(['Credit card', 'Cart'])
    expect(await page.$(`${panel} input, ${panel} textarea, ${panel} [aria-label="Section handoff status"]`)).toBeNull()
    const marks = () =>
      page.$$eval('[data-section-title] [data-section-handoff]', (marks) =>
        marks.map((el) => el.getAttribute('data-section-handoff')),
      )
    await expect.poll(marks).toEqual(['ready_for_dev', 'ready_for_dev'])
    await page.evaluate(() => window.canvasPageHarness.patchFrame('checkout', { html: '<p>New state</p>' }))
    await expect.poll(marks).toEqual(['changed', 'changed'])
    await page.waitForSelector(`${panel} p::-p-text(Changed since)`)
    await page.locator(`${panel} button::-p-text(Payment)`).click()
    await page.waitForSelector(`${panel} button::-p-text(Frames signed off · 0/1)`)
  })

  it('lets an approver open the handoff from the section menu on a phone', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await openCanvasPage(page, [checkout], '', { pages: [app] })
    await page.tap('[data-section-title=flow]')
    await page.tap('button[aria-label="Section options"]')
    await page.locator('[role="menuitem"]::-p-text(Section properties)').click()
    await page.waitForSelector('[role=dialog] [aria-label="Section handoff status"]')
    await page.$eval('[role=dialog]', (sheet) => Promise.all(sheet.getAnimations().map((a) => a.finished)))
    await page.tap('[role=dialog] [aria-label="Section handoff status"]')
    await page.locator('[role="menuitem"]::-p-text(Ready for dev)').click()
    await page.waitForSelector(`${panel} textarea`)
  })

  it('allows a restricted editor to rename the section without offering sign-off', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 930 })
    await openCanvasPage(page, [checkout], '', { approver: false, pages: [app] })
    await page.click('[data-section-title=flow]')
    await page.waitForSelector(`${panel} p::-p-text(Only approvers)`)
    expect(await page.$(`${panel} [aria-label="Section handoff status"]`)).toBeNull()
    expect(await page.$(`${panel} input[aria-label="Section name"]`)).not.toBeNull()
  })

  it('keeps canvas undo available when a handoff button has focus', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 930 })
    await openCanvasPage(page, [checkout], '', { pages: [app] })
    await page.click('[data-section-title=flow]')
    const x = () => page.$eval('[data-section=flow]', (el) => (el as HTMLElement).offsetLeft)
    await page.keyboard.press('ArrowRight')
    await expect.poll(x).toBe(1)
    await page.focus('[aria-label="Section handoff status"]')
    await page.keyboard.down('Meta')
    await page.keyboard.press('z')
    await page.keyboard.up('Meta')
    await expect.poll(x).toBe(0)
  })

  it('disables an open handoff after a peer changes the nested design', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1500, height: 930 })
    await openCanvasPage(page, [checkout], '', { pages: [app] })
    await page.click('[data-section-title=flow]')
    await page.locator('[aria-label="Section handoff status"]').click()
    await page.locator('[role="menuitem"]::-p-text(Ready for dev)').click()
    await page.waitForSelector(`${panel} textarea`)
    await page.evaluate(() => window.canvasPageHarness.patchFrame('checkout', { width: 171 }))
    await page.waitForSelector(`${panel} button[disabled]::-p-text(Save)`)
    await page.locator(`${panel} button::-p-text(Cancel)`).click()
    expect(await page.$('[data-section-handoff]')).toBeNull()
  })
})
