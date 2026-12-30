import type { Page } from 'puppeteer-core'
import type { WireComponentDef } from '../shared/components'
import type { DesignToken } from '../shared/designTokens'
import type { CanvasLibrary } from '../shared/api/components.ts'
import type {
  AgentTask,
  Canvas,
  CanvasPageInfo,
  DesignDecision,
  ElementComment,
  Frame,
  MemoryProposal,
  Presence,
} from '../shared/types'
import type { EditFailure } from '../src/lib/editFailures'
import { fixtureUrl } from './browser'

declare global {
  interface Window {
    canvasPageHarness: {
      seed: (frames: Frame[], canvas?: Partial<Canvas>) => void
      /** the page list as the room would send it after someone's edit */
      setPages: (pages: CanvasPageInfo[]) => void
      /** the canvas's tokens as the room's `tokens` message would set them */
      setTokens: (tokens: DesignToken[], themes: string[]) => void
      /** a component as the room's `component` message would set it */
      setComponent: (component: WireComponentDef) => void
      /** the agents' tasks as the room's init would carry them */
      setTasks: (tasks: AgentTask[]) => void
      /** the comments as the room's init would carry them */
      setComments: (comments: ElementComment[]) => void
      /** Design memory as the room would send it after a change */
      remember: (memory: { decisions?: DesignDecision[]; proposals?: MemoryProposal[] }) => void
      join: (presence: Presence) => void
      leave: (clientId: string) => void
      /** a frame changed as a peer's drag step or an agent's streamed chunk changes it */
      patchFrame: (id: string, patch: Partial<Frame>) => void
      /** the frame's HTML as the store holds it */
      frameHtml: (id: string) => string
      /** the canvas tool in use */
      tool: () => string
      /** the failed edits reported so far, as analytics would get them */
      editFailures: EditFailure[]
      /** a pan to the right that takes effect at once, where a wheel's waits for the next animation frame */
      pan: (x: number) => void
    }
  }
}

/** A frame on canvas `c`, the one the fixture opens. */
export function canvasFrame(frame: Pick<Frame, 'id' | 'name' | 'x' | 'y' | 'width' | 'height'>): Frame {
  return { canvasId: 'c', html: '<body></body>', createdAt: 0, updatedAt: 0, updatedBy: 'Tester', ...frame }
}

/**
 * Open the real canvas page on `frames` with no backend behind it, for tests
 * whose subject is what the browser does with the page: the room's socket
 * never opens, the session is a signed-in person, and every other API call is
 * answered with an empty object. `search` is the page URL's query, as a deep
 * link carries it. `canvas` is anything else the room's canvas would carry:
 * its pages, or the `landingPageId` the server sends for a library canvas.
 */
export async function openCanvasPage(
  page: Page,
  frames: Frame[],
  search = '',
  canvas: Partial<Canvas> = {},
): Promise<void> {
  await prepareCanvasPage(page)
  await showCanvasPage(page, frames, search, canvas)
}

/** The stubs alone, for a test that has something to do before the page loads. */
export async function prepareCanvasPage(page: Page): Promise<void> {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(window, 'WebSocket', {
      value: class {
        readyState = 0
        static OPEN = 1
        close() {}
      },
    })
  })
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return void request.continue()
    const body =
      path === '/api/auth/get-session'
        ? { user: { id: 'u', name: 'Tester', email: 'tester@test.dev' }, session: { id: 's', userId: 'u' } }
        : path === '/api/canvases/c/fonts'
          ? []
          : path === '/api/canvases/c/library'
            ? ({
                billing: false,
                entitled: false,
                canPublish: false,
                library: false,
                changes: [],
                updates: [],
              } satisfies CanvasLibrary)
            : /* answered already: the onboarding questions' overlay would take the canvas's clicks */
              path === '/api/me/onboarding'
              ? { profile: { role: null, intent: null } }
              : {}
    void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
}

/** Load the fixture, or load it again, on a prepared page. */
export async function showCanvasPage(
  page: Page,
  frames: Frame[],
  search = '',
  canvas: Partial<Canvas> = {},
): Promise<void> {
  await page.goto(fixtureUrl(`canvasPage.html${search}`))
  await page.waitForFunction(() => !!window.canvasPageHarness && !!document.querySelector('.stage'))
  await page.evaluate((frames, canvas) => window.canvasPageHarness.seed(frames, canvas), frames, canvas)
  /* an empty canvas has no frame title to wait for: its Layers rail is what shows */
  await page.waitForSelector(frames.length ? '[data-frame-title]' : '[data-slot="pages-panel"]')
  await pageOpened(page)
}

/** Until the page is in sight and at rest. The stage takes no input before the designs in view are drawn, and an event
 *  can miss what is on it while Chromium captures it to change their density (`waitForFrameZoom`). */
export async function pageOpened(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const stage = document.querySelector<HTMLElement>('.stage')
    if (!stage || document.querySelector('[data-page-cover]') || stage.matches(':active-view-transition')) return false
    const density = Math.max(1, Math.ceil(Number(stage.style.getPropertyValue('--zoom'))))
    const inView = [...document.querySelectorAll<HTMLIFrameElement>('.world iframe[data-doop-frame]')]
    return inView.every((el) => Number(el.style.zoom || 1) === density)
  })
}
