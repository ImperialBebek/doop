import { describe, expect, it } from 'vitest'
import { frameScreenshot } from '../server/render/previews.ts'
import { withSettleMarker } from '../server/render/quickScreenshot.ts'
import { findBrowserPath, openIsolatedPage } from '../server/render/screenshot.ts'
import { store } from '../server/canvas/store.ts'
import type { Frame } from '../shared/types.ts'

const canvasId = 'motion'
store.init([{ id: canvasId, name: 'Motion', createdAt: 0, updatedAt: 0, frames: [] }])

function frame(id: string, css: string): Frame {
  return {
    id,
    canvasId,
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 4200,
    createdAt: 0,
    updatedAt: 1,
    updatedBy: 'test',
    html: `<!doctype html><style>
      body { margin: 0 } div { height: 100px; background: blue }
      @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
      ${css}
    </style><div></div>`,
  }
}

describe.skipIf(!findBrowserPath())('agent screenshots', () => {
  it('finishes an entrance triggered by the final viewport, even for a cropped screenshot', async () => {
    const hero = frame('hero', '@media (min-height: 4100px) { div { animation: reveal 1s 60s both } }')
    const options = { maxHeight: 100 }
    const visible = await frameScreenshot(frame('visible', ''), 1, options)
    const hidden = await frameScreenshot(frame('hidden', 'div { opacity: 0 }'), 1, options)
    expect(visible.equals(hidden)).toBe(false)
    expect((await frameScreenshot(hero, 1, options)).equals(visible)).toBe(true)
    expect((await frameScreenshot(hero, 1, { ...options, finishAnimations: false })).equals(hidden)).toBe(true)
  }, 30_000)

  it('marks a quick screenshot ready after chained reveals, leaving loops and paused animations alone', async () => {
    const { page, close } = await openIsolatedPage()
    try {
      const html = `<!doctype html><html><head><style>
        @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
        div { animation: reveal 1s 60s both }
        span { animation: reveal 1s 60s infinite both }
        b { animation: reveal 1s 60s both paused }
      </style></head><body><div></div><span></span><b></b><i></i>
      <script>
        document.querySelector('div').onanimationend = () => {
          document.querySelector('i').animate([{opacity: 0}, {opacity: 1}], {duration: 60000, fill: 'both'})
        }
      </script></body></html>`
      await page.setContent(withSettleMarker(html, true))
      await page.waitForSelector('html[data-doop-render-settled]', { timeout: 3000 })
      expect(
        await page.evaluate(() =>
          Array.from(document.querySelectorAll('div,span,b,i'), (el) => el.getAnimations()[0]?.playState),
        ),
      ).toEqual(['finished', 'running', 'paused', 'finished'])
    } finally {
      await close()
    }
  }, 30_000)
})
