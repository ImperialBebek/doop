import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import { canvasFrame } from './canvasPageFixture'

describe.skipIf(!findBrowserPath())('shared frame modifiers', () => {
  const pages = pagePerTest()

  it('shares listeners across frames and clears the duplicate cursor on blur', async () => {
    const page = await pages.open()
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.elementPanelHarness)
    const session = await page.createCDPSession()
    const { result } = await session.send('Runtime.evaluate', { expression: 'window' })
    async function counts() {
      const { listeners } = await session.send('DOMDebugger.getEventListeners', { objectId: result.objectId! })
      return ['keydown', 'keyup', 'blur'].map((type) => listeners.filter((l) => l.type === type).length)
    }
    const frame = canvasFrame({ id: 'f', name: 'One', x: 20, y: 20, width: 250, height: 200 })
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), frame)
    await page.waitForSelector('[data-frame-surface]')
    const cursors = () =>
      page.$$eval('[data-frame-surface]', (els) => els.map((el) => (el as HTMLElement).style.cursor.includes('copy')))
    await page.keyboard.down('Alt')
    await expect.poll(cursors).toEqual([true])
    const one = await counts()
    await page.evaluate((frame) => {
      const state = window.commentPositionStore.getState()
      state.setCanvas({ ...state.canvas!, frames: [frame, { ...frame, id: 'g', x: 320, name: 'Two' }] })
    }, frame)
    await expect.poll(cursors).toEqual([true, true])
    expect(await counts()).toEqual(one)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await expect.poll(cursors).toEqual([false, false])
    await page.keyboard.up('Alt')
  })
})
