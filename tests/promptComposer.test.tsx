// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types'

/**
 * The prompt composer lives at the bottom of the Agents tab: Enter
 * queues the card, ⇧Enter breaks the line, and a ⌘/ focus request from the
 * page lands the keyboard in it.
 */

const mocks = vi.hoisted(() => ({
  addCard: vi.fn(() => Promise.resolve({})),
  uploadImageFrames: vi.fn<typeof import('../src/lib/frameClipboard').uploadImageFrames>().mockResolvedValue([]),
  agentAllowance: vi.fn(() => Promise.resolve({ used: 0, limit: 5, byoModel: false })),
  agentRunners: vi.fn<() => Promise<import('../shared/agentRunner').AgentRunners>>(),
}))
vi.mock('../src/lib/api', () => ({
  api: {
    addCard: mocks.addCard,
    agentAllowance: mocks.agentAllowance,
    /* the composer's model picker lists the connections a task can run on */
    agentRunners: mocks.agentRunners,
    /* the Activity tab reads its lines when shown */
    canvasActivity: () => Promise.resolve([]),
  },
  ApiError: class ApiError extends Error {},
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'alice' } } }) } }))
vi.mock(import('../src/lib/me'), async (original) => ({
  ...(await original()),
  currentMe: () => ({ id: 'alice', name: 'Alice', email: 'alice@test.dev', admin: false, billing: true, plan: 'free' }),
}))
vi.mock('../src/lib/frameClipboard', () => ({ uploadImageFrames: mocks.uploadImageFrames }))
vi.mock('../src/components/ChatPanel', () => ({ ChatPanel: () => null }))
vi.mock('../src/components/MemoryPanel', () => ({ MemoryPanel: () => null }))

const { useStore } = await import('../src/lib/store')
const { ActivityPanel } = await import('../src/components/ActivityPanel')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const canvas = { id: 'c1', name: 'Canvas', frames: [], pages: [] } as unknown as Canvas

let container: HTMLDivElement
let root: Root

async function render() {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <TooltipProvider>
        <ActivityPanel canvasId="c1" onClose={() => {}} />
      </TooltipProvider>,
    ),
  )
}

function composer(): HTMLTextAreaElement {
  const ta = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask the Doop Agent"]')
  if (!ta) throw new Error('composer not rendered')
  return ta
}

async function type(text: string) {
  const ta = composer()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    composer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.agentRunners.mockImplementation(() => Promise.resolve({ runners: [] }))
  useStore.setState({
    canvas,
    panelTab: 'tasks',
    composerFocusAt: 0,
    composerDrafts: {},
    composerSend: null,
    flyTo: null,
    selectedId: null,
    selectedIds: [],
    selectedSectionId: null,
    selectedSectionIds: [],
    selectedElement: null,
    selectedElements: [],
  })
})

const switchTab = (tab: 'tasks' | 'activity') => act(async () => useStore.getState().setPanelTab(tab))
const frameOn = (canvasId: string, id: string) =>
  ({ id, canvasId, name: id, x: 0, y: 0, width: 1, height: 1, html: '<p/>' }) as unknown as Canvas['frames'][number]
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('the Agents tab composer', () => {
  it('is docked in the tasks tab with its send button', async () => {
    await render()
    const send = Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Send')
    expect(send).toBeTruthy()
    expect(send!.disabled).toBe(true) // nothing typed yet
    expect(composer().closest('[data-slot="panel-tab-panel"]')?.getAttribute('data-state')).toBe('active')
  })

  it('sends on Enter and keeps a ⇧Enter draft', async () => {
    await render()
    await type('a hero for the pricing page')
    await press('Enter', { shiftKey: true })
    expect(mocks.addCard).not.toHaveBeenCalled()
    expect(composer().value).toBe('a hero for the pricing page')

    await press('Enter')
    expect(mocks.addCard).toHaveBeenCalledWith(
      'c1',
      'a hero for the pricing page',
      ['doop'],
      [],
      undefined,
      /* nothing connected: no pick, so the card runs on the default */
      undefined,
    )
    expect(composer().value).toBe('')
  })

  it('keeps the draft and explains that identical work is already in progress', async () => {
    mocks.addCard.mockResolvedValueOnce({ submission: 'existing' })
    await render()
    await type('a welcome screen')
    await press('Enter')
    expect(composer().value).toBe('a welcome screen')
    expect(useStore.getState().composerSend).toBeNull()
    expect(useStore.getState().notice?.text).toContain('already in the queue')
  })

  it('only clears a failed draft once its retry is accepted', async () => {
    mocks.addCard.mockResolvedValueOnce({ failedAt: 123, failureReason: 'No changes' })
    await render()
    await type('a welcome screen')
    await press('Enter')
    expect(composer().value).toBe('a welcome screen')
    expect(container.textContent).toContain('No changes')
    mocks.addCard.mockResolvedValueOnce({ submission: 'retry' })
    await press('Enter')
    expect(composer().value).toBe('')
    expect(useStore.getState().composerSend?.status).toBe('sent')
  })

  it('sends the selected section with its page unless the scope is dismissed', async () => {
    const section = { id: 'flow', name: 'Checkout', x: 0, y: 0, width: 600, height: 900 }
    useStore.setState({
      canvas: { ...canvas, pages: [{ id: 'mobile', name: 'Mobile', sections: [section] }] },
      activePageId: 'mobile',
    })
    useStore.getState().selectSection(section.id)
    await render()
    expect(container.textContent).toContain('Checkout')
    await type('wrap this')
    await press('Enter')
    const scope = { pageId: 'mobile', sectionId: 'flow' }
    expect(mocks.addCard).toHaveBeenCalledWith('c1', 'wrap this', ['doop'], [], scope, undefined)
    await press('Escape')
    await type('add a new page')
    await press('Enter')
    expect(mocks.addCard).toHaveBeenLastCalledWith('c1', 'add a new page', ['doop'], [], undefined, undefined)
  })

  it('targets the union of the frames when several sections are selected', async () => {
    const first = { id: 'one', name: 'Start', x: 0, y: 0, width: 100, height: 100 }
    const second = { ...first, id: 'two', name: 'End', x: 200 }
    useStore.setState({
      canvas: {
        ...canvas,
        pages: [{ id: 'mobile', name: 'Mobile', sections: [first, second] }],
        frames: [frameOn('c1', 'a'), { ...frameOn('c1', 'b'), x: 210 }, { ...frameOn('c1', 'other'), x: 500 }],
      },
      activePageId: 'mobile',
    })
    useStore.getState().selectSections(['one', 'two'])
    await render()
    expect(container.textContent).toContain('2 frames')
    await type('update both flows')
    await press('Enter')
    expect(mocks.addCard).toHaveBeenCalledWith(
      'c1',
      'update both flows',
      ['doop'],
      [],
      {
        frameId: 'b',
        additionalTargets: [{ frameId: 'a' }],
      },
      undefined,
    )
  })

  it('does not send a canvas-wide edit for two empty sections', async () => {
    const empty = { id: 'one', name: 'A', x: 0, y: 0, width: 100, height: 100 }
    const sections = [empty, { ...empty, id: 'two', x: 200 }]
    useStore.setState({
      canvas: { ...canvas, pages: [{ id: 'mobile', name: 'Mobile', sections }], frames: [] },
      activePageId: 'mobile',
    })
    useStore.getState().selectSections(['one', 'two'])
    await render()
    await type('add a login form')
    await press('Enter')
    expect(mocks.addCard).not.toHaveBeenCalled()
    await press('Escape')
    await act(async () => useStore.getState().upsertFrame(frameOn('c1', 'a')))
    await press('Enter')
    expect(mocks.addCard).toHaveBeenCalledWith('c1', 'add a login form', ['doop'], [], undefined, undefined)
  })

  it('scopes the card to the selected frame', async () => {
    useStore.setState({
      canvas: {
        ...canvas,
        frames: [{ id: 'f1', canvasId: 'c1', name: 'Hero', x: 0, y: 0, width: 1, height: 1, html: '<p/>' }],
      } as unknown as Canvas,
    })
    /* after the canvas: a send above left a camera watch on the store, and
       the frame "arriving" through it flies the camera, which resets the
       selection */
    useStore.getState().select('f1')
    await render()
    await type('make it bolder')
    await press('Enter')
    expect(mocks.addCard).toHaveBeenCalledWith('c1', 'make it bolder', ['doop'], [], { frameId: 'f1' }, undefined)
  })

  it('scopes an element selection to its picked selectors and leaves the rest of the frame alone', async () => {
    useStore.setState({ canvas: { ...canvas, frames: [frameOn(canvas.id, 'hero')] } })
    useStore.getState().select('hero')
    useStore.getState().pickElements('hero', ['#heading', '#subtitle'])
    await render()
    await type('increase the font size')
    await press('Enter')
    expect(mocks.addCard).toHaveBeenCalledWith(
      canvas.id,
      'increase the font size',
      ['doop'],
      [],
      {
        frameId: 'hero',
        selector: '#subtitle',
        additionalTargets: [{ frameId: 'hero', selector: '#heading' }],
      },
      undefined,
    )
  })

  async function pasteImages(...sizes: number[]) {
    const clipboard = new DataTransfer()
    for (const [i, size] of sizes.entries()) {
      const file = new File([], `page-${i}.png`, { type: 'image/png' })
      Object.defineProperty(file, 'size', { value: size })
      clipboard.items.add(file)
    }
    await act(async () => {
      composer().dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true }))
    })
  }

  it.each([
    { scope: 'a personal canvas', workspaceId: undefined },
    { scope: 'a workspace canvas', workspaceId: 'ws1' },
  ])('accepts a 100 MB screenshot on $scope and flags one byte over', async ({ workspaceId }) => {
    useStore.setState({ canvas: { ...canvas, workspaceId } })
    await render()
    const max = 100 * 1024 * 1024
    await pasteImages(max, max + 1)
    expect(container.querySelector('img[alt="page-0.png"]')).toBeTruthy()
    expect(container.querySelector('img[alt="page-1.png"]')).toBeNull()
    expect(container.textContent).toContain('“page-1.png” exceeds the 100 MB limit')
  })

  it('lets the server reassess a personal upload after a workspace upgrade without reloading', async () => {
    await render()
    await type('Match this reference')
    await pasteImages(30 * 1024 * 1024)
    mocks.uploadImageFrames.mockRejectedValueOnce(new Error('the limit is 25 MB on the Free plan'))
    await press('Enter')
    expect(container.textContent).toContain('the limit is 25 MB on the Free plan')
    expect(mocks.addCard).not.toHaveBeenCalled()
    expect(composer().value).toBe('Match this reference')
    expect(container.querySelector('img[alt="page-0.png"]')).toBeTruthy()

    // An admin added Alice to a paid workspace. The browser still has the Free plan cached.
    mocks.uploadImageFrames.mockResolvedValueOnce([frameOn(canvas.id, 'reference')])
    await press('Enter')
    expect(mocks.uploadImageFrames).toHaveBeenCalledTimes(2)
    expect(mocks.uploadImageFrames.mock.calls[1]?.[1][0]?.size).toBe(30 * 1024 * 1024)
    expect(mocks.addCard).toHaveBeenCalledExactlyOnceWith(
      canvas.id,
      'Match this reference',
      ['doop'],
      ['reference'],
      undefined,
      undefined,
    )
  })

  it('keeps the draft and attachment at 129 targets, then sends both at 128', async () => {
    const ids = Array.from({ length: 129 }, (_, i) => `frame-${i}`)
    useStore.setState({ canvas: { ...canvas, frames: ids.map((id) => frameOn(canvas.id, id)) } })
    useStore.getState().selectMany(ids)
    await render()
    const draft = 'Match these frames to the reference'
    await type(draft)
    const reference = new File(['reference'], 'reference.png', { type: 'image/png' })
    const clipboard = new DataTransfer()
    clipboard.items.add(reference)
    await act(async () => {
      composer().dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true }))
    })

    await press('Enter')
    expect(mocks.uploadImageFrames).not.toHaveBeenCalled()
    expect(mocks.addCard).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Select up to 128 targets per prompt.')
    expect(composer().value).toBe(draft)
    expect(container.querySelector('img[alt="reference.png"]')).toBeTruthy()

    const allowed = ids.slice(0, 128)
    await act(async () => useStore.getState().selectMany(allowed))
    mocks.uploadImageFrames.mockResolvedValueOnce([frameOn(canvas.id, 'reference-frame')])
    await press('Enter')
    expect(mocks.uploadImageFrames).toHaveBeenCalledExactlyOnceWith(canvas.id, [reference], expect.anything())
    expect(mocks.addCard).toHaveBeenCalledExactlyOnceWith(
      canvas.id,
      draft,
      ['doop'],
      ['reference-frame'],
      { frameId: allowed.at(-1), additionalTargets: allowed.slice(0, -1).map((frameId) => ({ frameId })) },
      undefined,
    )
  })

  it('takes the keyboard on a focus request', async () => {
    await render()
    expect(document.activeElement).not.toBe(composer())
    await act(async () => useStore.getState().requestComposerFocus())
    expect(document.activeElement).toBe(composer())
  })

  it('is not in the other tabs', async () => {
    useStore.setState({ panelTab: 'activity' })
    await render()
    expect(container.querySelector('textarea[aria-label="Ask the Doop Agent"]')).toBeNull()
  })

  it('keeps the draft across a tab switch, per canvas', async () => {
    await render()
    await type('half a thought')
    await switchTab('activity')
    expect(container.querySelector('textarea')).toBeNull()
    await switchTab('tasks')
    expect(composer().value).toBe('half a thought')
    expect(useStore.getState().composerDrafts).toEqual({ c1: 'half a thought' })
  })

  it('still reports a send that failed while another tab was open', async () => {
    let fail!: (err: Error) => void
    mocks.addCard.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    await render()
    await type('a footer')
    await press('Enter')
    expect(composer().disabled).toBe(true) // in flight

    await switchTab('activity')
    await act(async () => fail(new Error('upload failed')))
    await switchTab('tasks')
    expect(container.textContent).toContain('upload failed')
    expect(composer().value).toBe('a footer') // the draft is there for a retry
    expect(composer().disabled).toBe(false)

    /* touching the draft takes the failure down */
    await type('a footer, retried')
    expect(container.textContent).not.toContain('upload failed')
  })

  it('flies the camera to the first new frame on this canvas only', async () => {
    await render()
    await type('a hero')
    await press('Enter')
    expect(useStore.getState().flyTo).toBeNull()

    /* another canvas opened before the agent delivered: its frames are not
       deliverables, and the watch is over */
    useStore.setState({ canvas: null })
    useStore.setState({ canvas: { ...canvas, id: 'c2', frames: [frameOn('c2', 'elsewhere')] } })
    expect(useStore.getState().flyTo).toBeNull()
    useStore.setState({ canvas: { ...canvas, frames: [frameOn('c1', 'late')] } })
    expect(useStore.getState().flyTo).toBeNull()
  })

  it('flies the camera to the first new frame after a send', async () => {
    await render()
    await type('a hero')
    await press('Enter')
    useStore.setState({ canvas: null }) // a reconnect, not a navigation
    useStore.setState({ canvas: { ...canvas, frames: [frameOn('c1', 'delivered')] } })
    expect(useStore.getState().flyTo).toMatchObject({ frameId: 'delivered' })
  })

  /* OpenAI ended the ChatGPT sign-in the composer would send to: anything
     sent there fails, so it says so and points at the way back */
  it('offers the reconnect when the picked connection is signed out', async () => {
    mocks.agentRunners.mockImplementation(() =>
      Promise.resolve({
        runners: [{ provider: 'chatgpt', name: 'ChatGPT', model: 'gpt-6.2-sol', models: [], signedOut: true }],
        default: 'chatgpt',
      }),
    )
    await render()
    expect(container.textContent).toContain('Your ChatGPT sign-in expired')
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Reconnect')).toBe(true)
  })
})
