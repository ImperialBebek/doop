// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceSummary } from '../shared/types'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  notice: vi.fn(),
  me: { billing: true, plan: 'team' },
  api: { createWorkspace: vi.fn(), moveCanvas: vi.fn() },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/navigate', () => ({ navigate: vi.fn() }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ada' } } }) } }))
vi.mock('../src/lib/me', () => ({ useMe: () => mocks.me }))
vi.mock('../src/lib/api', async (original) => ({ ...(await original<object>()), call: mocks.call, api: mocks.api }))
vi.mock('../src/lib/components', () => ({
  LIBRARY_COMPONENT_DRAG_TYPE: 'x',
  libraryDragData: vi.fn(),
  placeComponent: vi.fn(),
}))
vi.mock('../src/lib/store', () => ({
  useStore: Object.assign(() => undefined, { getState: () => ({ pushNotice: mocks.notice }) }),
}))
import { ApiError } from '../src/lib/api'
import { LibraryUpgradeFlow } from '../src/components/LibrarySection'
import { PlanSettings } from '../src/components/PlanSettings'
import { MoveCanvasModal } from '../src/components/WorkspaceModals'
import { alertText, button, click, pick, type } from './support/dialogs'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* The dialogs around workspaces, and where they are opened from: making one, moving a canvas into one, and the plan
   an account has through one. */

const workspace = (over: Partial<WorkspaceSummary> = {}) =>
  ({
    id: 'ws1',
    name: 'Acme',
    role: 'owner',
    status: 'active',
    active: true,
    plan: 'team',
    ...over,
  }) as WorkspaceSummary

let host: HTMLDivElement
let root: Root
let held: WorkspaceSummary[]
let failing: boolean
const render = (node: ReactNode) => act(async () => root.render(withQueries(node)))
const text = () => document.body.textContent ?? ''

beforeEach(() => {
  for (const fn of [mocks.call, mocks.notice, ...Object.values(mocks.api)]) fn.mockReset()
  mocks.me = { billing: true, plan: 'team' }
  held = []
  failing = false
  mocks.call.mockImplementation(async (key: string) => {
    if (failing) throw new Error('offline')
    if (key === 'GET /api/workspaces') return { workspaces: [...held], billing: { enabled: true } }
    throw new Error(`unexpected ${key}`)
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const onClose = vi.fn()
const onDone = vi.fn()
const flow = () => (
  <LibraryUpgradeFlow
    canvas={{ id: 'c1', name: 'Kit' }}
    wall={{}}
    reason="Libraries need a plan."
    onClose={onClose}
    onDone={onDone}
  />
)

it('makes a workspace for a library and moves the canvas into it', async () => {
  onDone.mockReset()
  mocks.api.createWorkspace.mockImplementation(async (name: string) => {
    held.push(workspace({ name }))
    return held[0]
  })
  mocks.api.moveCanvas.mockResolvedValue({ ok: true })
  await render(flow())
  await type(document.querySelector('input')!, ' Acme ')
  await click('Create workspace')
  expect(mocks.api.createWorkspace).toHaveBeenCalledWith('Acme')
  expect(mocks.api.moveCanvas).toHaveBeenCalledWith('c1', 'ws1')
  expect(onDone).toHaveBeenCalledTimes(1)
})

it('does not offer to make a workspace to someone whose workspaces could not be loaded', async () => {
  held = [workspace()]
  failing = true
  await render(flow())
  expect(alertText()).toContain('Could not load your workspaces.')
  expect(text()).not.toContain('Create workspace')
  /* a screen reader names the dialog by its title */
  const title = document.querySelector('[role=dialog]')?.getAttribute('aria-labelledby')
  expect(document.getElementById(title ?? '')?.textContent).toContain('Kit')
  failing = false
  await click('Retry')
  expect(text()).toContain('Move')
  expect(text()).toContain('Acme')
})

it('says why a workspace could not be made and keeps its name', async () => {
  mocks.api.createWorkspace.mockRejectedValue(new Error('offline'))
  await render(flow())
  await type(document.querySelector('input')!, 'Acme')
  await click('Create workspace')
  expect(document.querySelector('input')!.value).toBe('Acme')
  expect(button('Create workspace')!.disabled).toBe(false)
  expect(mocks.api.moveCanvas).not.toHaveBeenCalled()
})

it('moves a canvas, says why it could not, and hands a workspace without a plan to the caller', async () => {
  const onMoved = vi.fn()
  const onPaywall = vi.fn()
  await render(
    <MoveCanvasModal
      canvas={{ id: 'c1', name: 'Kit', workspaceId: 'ws1' }}
      workspaces={[workspace(), workspace({ id: 'ws2', name: 'Beta' })]}
      onClose={() => {}}
      onMoved={onMoved}
      onPaywall={onPaywall}
    />,
  )
  await pick('Destination', 'Beta')
  mocks.api.moveCanvas.mockRejectedValueOnce(new ApiError(500, '{}'))
  await click('Move canvas')
  expect(document.querySelector('.text-accent-ink')).not.toBeNull()

  mocks.api.moveCanvas.mockRejectedValueOnce(new ApiError(402, JSON.stringify({ workspaceId: 'ws2' })))
  await click('Move canvas')
  expect(onPaywall).toHaveBeenCalledWith('ws2')
  expect(document.querySelector('.text-accent-ink')).toBeNull()

  mocks.api.moveCanvas.mockResolvedValueOnce({ ok: true })
  await click('Move canvas')
  expect(onMoved).toHaveBeenCalledWith('ws2')
})

it('names the workspace an account is on Pro through, and says when it could not be loaded', async () => {
  held = [workspace()]
  failing = true
  await render(<PlanSettings />)
  expect(alertText()).toContain('Could not load the plan details.')
  failing = false
  await click('Retry')
  expect(text()).toContain('Through Acme.')
  expect(button('Manage billing')).toBeDefined()
})

it('asks for no workspaces on Free, where none is named', async () => {
  mocks.me = { billing: true, plan: 'free' }
  await render(<PlanSettings />)
  expect(mocks.call).not.toHaveBeenCalled()
  expect(button('Upgrade to Pro')).toBeDefined()
})
