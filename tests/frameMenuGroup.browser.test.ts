import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import type { Frame } from '../shared/types'
import { findBrowserPath } from '../server/render/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

declare global {
  interface Window {
    /** the frame of each closed or open frame menu that rendered, one entry a render */
    frameMenuRenders: string[]
  }
}

const ready: Frame['approval'] = {
  status: 'ready_for_dev',
  approvedBy: 'Tester',
  approvedByUserId: 'u',
  approvedAt: 0,
  approvedFrameUpdatedAt: 0,
}

/* A frame's right-click menu names what Hide, Lock and Set status will do to its group: the selection when the
   frame is in it, otherwise the frame alone. */
describe.skipIf(!findBrowserPath())("a frame menu's Hide, Lock and Set status items", () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    await openCanvasPage(page, [
      { ...canvasFrame({ id: 'one', name: 'One', x: 0, y: 40, width: 200, height: 120 }), approval: ready },
      canvasFrame({ id: 'two', name: 'Two', x: 280, y: 40, width: 200, height: 120 }),
      { ...canvasFrame({ id: 'three', name: 'Three', x: 560, y: 40, width: 200, height: 120 }), locked: true },
      { ...canvasFrame({ id: 'four', name: 'Four', x: 840, y: 40, width: 200, height: 120 }), hidden: true },
    ])
  })

  const title = (name: string) => `div:has(iframe[title="${name}"]) > [data-frame-title]`
  /* each item's label, without its key hint */
  async function menuLabels(target: string): Promise<string[]> {
    await page.click(target, { button: 'right' })
    await page.waitForSelector('[role="menu"]')
    const labels = await page.$$eval('[role="menu"] [role="menuitem"]', (items) =>
      items.map((item) => item.firstChild?.textContent ?? ''),
    )
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    return labels
  }
  async function selectOneAndTwo() {
    await page.click(title('One'))
    await page.keyboard.down('Shift')
    await page.click(title('Two'))
    await page.keyboard.up('Shift')
  }

  it('acts on the frame alone when nothing is selected', async () => {
    expect(await menuLabels(title('One'))).toEqual(expect.arrayContaining(['Hide', 'Lock', 'Set status']))
    expect(await menuLabels(title('Three'))).toEqual(expect.arrayContaining(['Hide', 'Unlock', 'Set status']))
  })

  it('acts on the whole selection from a frame in it, and on the frame alone from one outside it', async () => {
    await selectOneAndTwo()
    expect(await menuLabels(title('One'))).toEqual(
      expect.arrayContaining(['Hide 2 frames', 'Lock 2 frames', 'Set status of 2 frames']),
    )
    expect(await menuLabels(title('Three'))).toEqual(expect.arrayContaining(['Hide', 'Unlock', 'Set status']))
  })

  it('acts on the same groups from a Layers row', async () => {
    expect(await menuLabels('[data-row-key="four"]')).toEqual(expect.arrayContaining(['Show', 'Lock']))
    await selectOneAndTwo()
    expect(await menuLabels('[data-row-key="two"]')).toEqual(
      expect.arrayContaining(['Hide 2 frames', 'Lock 2 frames', 'Set status of 2 frames']),
    )
  })
})

/**
 * Counts the frame menus' renders through React's devtools hook, which a
 * production build calls on every commit too. A frame menu is the component
 * given a frame and the ref of the point it opened at; each render gives it a
 * fresh list of hooks, so a list not seen before is a render.
 */
async function countFrameMenuRenders(page: Page): Promise<void> {
  await page.evaluateOnNewDocument(() => {
    type Fiber = {
      tag: number
      child: Fiber | null
      sibling: Fiber | null
      alternate: Fiber | null
      memoizedState: object | null
      memoizedProps: { frame?: { id?: string }; at?: { current?: unknown } } | null
    }
    const FUNCTION_COMPONENT = 0
    const seen = new WeakSet<object>()
    window.frameMenuRenders = []
    Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
      value: {
        supportsFiber: true,
        renderers: new Map(),
        inject: () => 1,
        checkDCE: () => {},
        onScheduleFiberRoot: () => {},
        onCommitFiberUnmount: () => {},
        onPostCommitFiberRoot: () => {},
        onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
          const stack: Fiber[] = [root.current]
          for (let fiber = stack.pop(); fiber; fiber = stack.pop()) {
            if (fiber.child) stack.push(fiber.child)
            if (fiber.sibling) stack.push(fiber.sibling)
            const props = fiber.memoizedProps
            if (fiber.tag !== FUNCTION_COMPONENT || !props?.frame?.id || !props.at || !('current' in props.at)) continue
            const lists = [fiber.memoizedState, fiber.alternate?.memoizedState].filter((list) => !!list)
            if (lists.some((list) => !seen.has(list))) window.frameMenuRenders.push(props.frame.id)
            for (const list of lists) seen.add(list)
          }
        },
      },
    })
  })
}

/* no frame keeps a menu mounted while closed (one host draws the open one), so
   a change elsewhere renders none */
describe.skipIf(!findBrowserPath())('a closed frame menu', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1400, height: 900 })
    /* the Layers rows render on every selection change, menus and all: the
       frames on the stage are the ones a selection leaves alone */
    await page.evaluateOnNewDocument(() => localStorage.setItem('doop:layers-open', '0'))
    await countFrameMenuRenders(page)
    await openCanvasPage(page, [
      canvasFrame({ id: 'one', name: 'One', x: 0, y: 40, width: 200, height: 120 }),
      canvasFrame({ id: 'two', name: 'Two', x: 280, y: 40, width: 200, height: 120 }),
      canvasFrame({ id: 'three', name: 'Three', x: 560, y: 40, width: 200, height: 120 }),
      canvasFrame({ id: 'four', name: 'Four', x: 840, y: 40, width: 200, height: 120 }),
    ])
  })

  const nextFrames = () =>
    page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

  it('does not render when another frame is selected', async () => {
    await nextFrames()
    await page.evaluate(() => (window.frameMenuRenders = []))
    await page.click('div:has(iframe[title="One"]) > [data-frame-title]')
    await page.waitForSelector('div:has(iframe[title="One"])[data-frame-box] [data-frame-title]')
    await nextFrames()
    /* no frame menu is mounted until one is opened (useContextMenu) */
    expect(await page.evaluate(() => window.frameMenuRenders)).toEqual([])
    /* the count does see one once it opens */
    await page.click('div:has(iframe[title="Two"]) > [data-frame-title]', { button: 'right' })
    await page.waitForSelector('[role="menu"]')
    expect(await page.evaluate(() => window.frameMenuRenders)).toContain('two')
  })
})
