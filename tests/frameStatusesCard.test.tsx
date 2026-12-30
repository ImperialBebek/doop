// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation } from '@tanstack/react-query'
import type { WorkspaceDetail, WorkspaceSummary } from '../shared/types'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses'
import { FrameStatusesCard } from '../src/components/FrameStatusesCard'
import { api } from '../src/lib/api'
import type { Change } from '../src/lib/queries'
import { withQueries } from './support/queries'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ws = { id: 'w', frameStatuses: DEFAULT_FRAME_STATUSES, frameStatusesCustom: false } as unknown as WorkspaceDetail

/* the Workspace page makes every change of its panes through one mutation */
function Card({ ws }: { ws: WorkspaceDetail }) {
  return <FrameStatusesCard ws={ws} admin change={useMutation({ mutationFn: ({ write }: Change) => write() })} />
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function render(detail: WorkspaceDetail) {
  act(() => root.render(withQueries(<Card ws={detail} />)))
}

const names = () => [...container.querySelectorAll('input')].map((input) => input.value)

function rename(index: number, value: string) {
  const input = container.querySelectorAll('input')[index]!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!

it('keeps the saved list on screen before the workspace details are fetched again', async () => {
  const saved = DEFAULT_FRAME_STATUSES.map((s) => (s.category === 'done' ? { ...s, name: 'Shipped' } : s))
  vi.spyOn(api, 'setWorkspaceFrameStatuses').mockResolvedValue({
    frameStatuses: saved,
    frameStatusesCustom: true,
  } as unknown as WorkspaceSummary)
  render(ws)
  rename(3, 'Shipped')
  await act(async () => button('Save').click())
  /* the details have not been fetched again: the card still shows what was saved */
  expect(names()).toContain('Shipped')
  expect(button('Save').disabled).toBe(true)
  /* then they arrive, carrying the same list */
  render({ ...ws, frameStatuses: saved, frameStatusesCustom: true })
  expect(names()).toContain('Shipped')
})

it('takes another admin’s change while nothing is being edited, and keeps an edit in progress', () => {
  render(ws)
  const theirs = DEFAULT_FRAME_STATUSES.map((s) => (s.category === 'review' ? { ...s, name: 'In review' } : s))
  render({ ...ws, frameStatuses: theirs })
  expect(names()).toContain('In review')
  rename(0, 'Sketch')
  render({ ...ws, frameStatuses: [...DEFAULT_FRAME_STATUSES] })
  expect(names()).toContain('Sketch')
})
