import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { fixtureUrl, nextFrames, pagePerTest } from './browser'
import { canvasFrame } from './canvasPageFixture'
import { countRenders, renderCount, resetRenderCounts } from './renderCounts'

describe.skipIf(!findBrowserPath())('frame presence', () => {
  const pages = pagePerTest()
  it('renders only frames whose list of editors changes', async () => {
    const page = await pages.open()
    await countRenders(page, { frame: 'iframe[title="Board"]' })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => !!window.elementPanelHarness)
    const frame = canvasFrame({ id: 'f', name: 'Board', x: 30, y: 20, width: 400, height: 300 })
    frame.html = '<body>Board</body>'
    await page.evaluate((frame) => window.elementPanelHarness.seed(frame), frame)
    const doc = await (await page.waitForSelector('iframe[title="Board"]'))!.contentFrame()
    await doc.waitForFunction(() => document.body.textContent?.includes('Board'))
    await nextFrames(page)
    const update = async (clientId: string, activeFrameId: string) => {
      await resetRenderCounts(page)
      await page.evaluate(
        (clientId, activeFrameId) => {
          window.commentPositionStore
            .getState()
            .upsertPresence({ clientId, name: clientId, kind: 'user', color: '#2255bb', activeFrameId })
        },
        clientId,
        activeFrameId,
      )
      await nextFrames(page)
      return renderCount(page, 'frame')
    }
    expect(await update('Alice', 'other')).toBe(0)
    expect(await update('Bob', 'f')).toBeGreaterThan(0)
    expect(await update('Alice', 'third')).toBe(0)
    expect(await update('Bob', 'third')).toBeGreaterThan(0)
  })
})
