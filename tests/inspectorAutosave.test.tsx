// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { requestUrl } from './support/requestUrl.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Frame } from '../shared/types'
import { Inspector } from '../src/components/Inspector'
import { TooltipProvider } from '../src/components/ui/tooltip'
import { api } from '../src/lib/api'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { useFrameSaves } from '../src/lib/frameSaves'
import { useStore } from '../src/lib/store'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const a: Frame = {
  id: 'a',
  canvasId: 'c',
  name: 'A',
  html: 'first',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Designer',
}
const b = { ...a, id: 'b', name: 'B', html: 'second' }
let container: HTMLDivElement
let root: Root

function holdSave() {
  let resolve!: (frame: Frame) => void
  let reject!: (error: Error) => void
  vi.mocked(api.updateFrame).mockReturnValueOnce(
    new Promise<Frame>((yes, no) => {
      resolve = yes
      reject = no
    }),
  )
  return { resolve, reject }
}

function show(frame: Frame | null) {
  act(() =>
    root.render(
      frame && (
        <TooltipProvider>
          <Inspector frame={frame} />
        </TooltipProvider>
      ),
    ),
  )
}

const field = () => container.querySelector('textarea')!
function type(html: string) {
  act(() => {
    const input = field()
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, html)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function tick(ms = 700) {
  await act(async () => vi.advanceTimersByTime(ms))
}

beforeEach(() => {
  vi.useFakeTimers()
  openEditorSession('c')
  useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [a, b], createdAt: 1, updatedAt: 1 })
  useStore.setState({ notice: null })
  vi.spyOn(api, 'updateFrame').mockImplementation(async (id, patch) => ({ ...a, id, ...patch }))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  show(a)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  editorSession().dispose()
  useFrameSaves.setState({ pending: {} })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('saves both frames when typing in the next frame before the debounce expires', async () => {
  type('A1')
  type('A2')
  show(b)
  expect(field().value).toBe('second')
  type('B1')
  await tick()
  expect(vi.mocked(api.updateFrame).mock.calls).toEqual([
    ['a', { html: 'A2' }],
    ['b', { html: 'B1' }],
  ])
  expect(useFrameSaves.getState().pending).toEqual({})
  expect(editorSession().history.undo).toMatchObject([{ frameId: 'a' }, { frameId: 'b' }])
})

it('keeps an in-flight draft on a quick return and ignores its failure after more typing', async () => {
  const slow = holdSave()
  type('A1')
  await tick()
  show(b)
  show(a)
  expect(field().value).toBe('A1')
  type('A2')
  await act(async () => slow.reject(new Error('old failure')))
  expect(useStore.getState().notice).toBeNull()
  await tick()
  expect(field().value).toBe('A2')
  expect(container.querySelector('footer')!.textContent).toContain('saved')
})

it('keeps the next frame idle when a previous save completes', async () => {
  const slow = holdSave()
  type('A1')
  await tick()
  show(b)
  await act(async () => slow.resolve(a))
  expect(container.querySelector('footer')!.textContent).toContain('last edit by Designer')
  expect(field().value).toBe('second')
})

it('submits the last edit on close and keeps late failures out of a new visit', async () => {
  const slow = holdSave()
  type('A1')
  show(null)
  openEditorSession('c')
  await tick()
  expect(api.updateFrame).toHaveBeenCalledWith('a', { html: 'A1' })
  await act(async () => slow.reject(new Error('old failure')))
  expect(useStore.getState().notice).toBeNull()
  expect(editorSession().history.undo).toEqual([])
  expect(useFrameSaves.getState().pending).toEqual({})
})

it('orders slow writes within one frame and keeps their original destination after navigation', async () => {
  vi.mocked(api.updateFrame).mockRestore()
  let release!: (response: Response) => void
  const calls: [string, string][] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { html } = JSON.parse(expectText(init?.body ?? '{}')) as { html: string }
    calls.push([requestUrl(url), html])
    if (html === 'A1')
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    return Response.json({ ...a, html })
  })
  type('A1')
  await tick()
  type('A2')
  await tick()
  show(b)
  type('B1')
  await tick()
  expect(calls).toEqual([
    ['/api/frames/a', 'A1'],
    ['/api/frames/b', 'B1'],
  ])
  expect(useFrameSaves.getState().pending.a).toBeGreaterThan(0)
  show(null)
  openEditorSession('other')
  useStore
    .getState()
    .setCanvas({ id: 'other', name: 'Other', frameStore: 'actor', frames: [], createdAt: 1, updatedAt: 1 })
  await act(async () => release(Response.json({ ...a, html: 'A1' })))
  expect(calls).toEqual([
    ['/api/frames/a', 'A1'],
    ['/api/frames/b', 'B1'],
    ['/api/frames/a', 'A2'],
  ])
  expect(editorSession().history.undo).toEqual([])
  expect(useFrameSaves.getState().pending).toEqual({})
})

it('keeps a rejected draft through remote updates and a panel close', async () => {
  vi.mocked(api.updateFrame).mockRejectedValueOnce(new Error('offline'))
  type('unsaved')
  await tick()
  expect(useStore.getState().notice).not.toBeNull()
  show(null)
  show({ ...a, html: 'remote' })
  await tick()
  expect(field().value).toBe('unsaved')
  const picker = container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Status"]')!
  act(() => picker.focus())
  act(() => {
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  })
  const approved = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === 'Approved')
  expect(approved?.hasAttribute('data-disabled')).toBe(true)
})

it('pulls the latest streamed HTML on blur without replacing focused text', async () => {
  act(() => field().focus())
  show({ ...a, html: 'chunk' })
  show({ ...a, html: 'complete' })
  await tick()
  expect(field().value).toBe('first')
  act(() => field().blur())
  await tick(250)
  expect(field().value).toBe('complete')
  expect(api.updateFrame).not.toHaveBeenCalled()
})
