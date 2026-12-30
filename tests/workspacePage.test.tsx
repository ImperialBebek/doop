// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceDetail } from '../shared/types'

const mocks = vi.hoisted(() => ({
  call: vi.fn<(key: string, ...args: unknown[]) => Promise<unknown>>(),
  navigate: vi.fn(),
  api: {
    inviteToWorkspace: vi.fn(),
    removeWorkspaceMember: vi.fn(),
    setWorkspaceSeats: vi.fn(),
    syncWorkspaceBilling: vi.fn(),
    updateWorkspace: vi.fn(),
  },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/navigate', () => ({ navigate: mocks.navigate }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ada' } } }) } }))
vi.mock('../src/lib/api', async (original) => ({ ...(await original<object>()), call: mocks.call, api: mocks.api }))
vi.mock('../src/components/AppRail', async (original) => ({ ...(await original<object>()), AppRail: () => null }))
vi.mock('../src/components/WorkspaceModals', () => ({
  NameWorkspaceModal: () => <p>name it</p>,
  UpgradeModal: ({ reason }: { reason?: string }) => <p>{`plans: ${reason}`}</p>,
}))
import { ApiError } from '../src/lib/api'
import { noteNameAfterCheckout } from '../src/lib/upgrade'
import { Workspace } from '../src/pages/Workspace'
import { alertText, click, pick, type } from './support/dialogs'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* what the server holds: a write changes it, and the page shows it by reading it again */
let ws: WorkspaceDetail
let failure: Error | undefined
const member = (userId: string, role: 'owner' | 'member') => ({
  userId,
  name: userId,
  email: `${userId}@example.com`,
  role,
  addedAt: 1,
})

let host: HTMLDivElement
let root: Root
const open = (search = '') => {
  history.replaceState(null, '', `/w/ws1${search}`)
  return act(async () => root.render(withQueries(<Workspace workspaceId="ws1" />)))
}
const text = () => document.body.textContent ?? ''
const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!

beforeEach(() => {
  for (const fn of [mocks.call, mocks.navigate, ...Object.values(mocks.api)]) fn.mockReset()
  localStorage.clear()
  failure = undefined
  ws = {
    id: 'ws1',
    name: 'Acme',
    role: 'owner',
    active: true,
    plan: 'team',
    status: 'active',
    interval: 'month',
    seats: 2,
    seatsBought: 2,
    memberCount: 2,
    canvasCount: 3,
    createdAt: 1,
    libraryPublish: 'everyone',
    linkSharing: 'allowed',
    approvals: 'editors',
    personalCanvases: 'allowed',
    frameStatuses: [],
    members: [member('ada', 'owner'), member('grace', 'member')],
    invites: [],
    billing: { enabled: true, portal: true },
  } as unknown as WorkspaceDetail
  mocks.call.mockImplementation(async (key: string) => {
    if (key === 'GET /api/workspaces') return { workspaces: [ws], billing: { enabled: true } }
    if (failure) throw failure
    return structuredClone(ws)
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('says that a workspace could not be loaded, not that it is gone, and Retry loads it', async () => {
  failure = new ApiError(500, '{}')
  await open()
  expect(alertText()).toContain('Could not load the workspace.')
  expect(text()).not.toContain('Workspace not found')
  failure = undefined
  await click('Retry')
  expect(text()).toContain('grace@example.com')
})

it('says that a workspace is gone when the server knows none', async () => {
  failure = new ApiError(404, '{}')
  await open()
  expect(text()).toContain('Workspace not found')
})

it('lists someone invited once the workspace was read again, and says so', async () => {
  mocks.api.inviteToWorkspace.mockImplementation(async (_id: string, email: string) => {
    ws.members.push({ ...member('joan', 'member'), email } as WorkspaceDetail['members'][number])
    return { member: { name: 'Joan' } }
  })
  await open()
  await type(field('Email to invite'), ' joan@example.com ')
  await click('Invite')
  expect(mocks.api.inviteToWorkspace).toHaveBeenCalledWith('ws1', 'joan@example.com', 'member')
  expect(text()).toContain('joan@example.com')
  expect(text()).toContain('Joan')
  expect(field('Email to invite').value).toBe('')
})

it('shows the plans when a write needs one, and keeps the address', async () => {
  mocks.api.inviteToWorkspace.mockRejectedValue(new ApiError(402, JSON.stringify({ workspaceId: 'ws1' })))
  await open()
  await type(field('Email to invite'), 'joan@example.com')
  await click('Invite')
  expect(text()).toContain('plans: ')
  expect(field('Email to invite').value).toBe('joan@example.com')
})

it('saves a setting and shows what the server then holds', async () => {
  mocks.api.updateWorkspace.mockImplementation(async (_id: string, patch: object) => void Object.assign(ws, patch))
  await open('?pane=general')
  await pick('Who can approve frames', 'Approvers only')
  expect(mocks.api.updateWorkspace).toHaveBeenLastCalledWith('ws1', { approvals: 'approvers' })
  expect(document.querySelector('[aria-label="Who can approve frames"]')?.textContent).toContain('Approvers only')
  expect(text()).toContain('Setting saved')
  await type(field('Workspace name'), 'Acme Studio')
  await click('Save')
  expect(mocks.api.updateWorkspace).toHaveBeenLastCalledWith('ws1', { name: 'Acme Studio' })
  expect(document.querySelector('nav b')?.textContent).toBe('Acme Studio')
  expect(field('Workspace name').value).toBe('Acme Studio')
})

it('keeps the seats just picked on screen until the workspace was read again', async () => {
  let land: () => void = () => {}
  mocks.api.setWorkspaceSeats.mockImplementation(async (_id: string, seats: number) => {
    ws.seatsBought = ws.seats = seats
    await new Promise<void>((resolve) => (land = resolve))
  })
  await open('?pane=billing')
  await click('More seats')
  await click('Update seats')
  expect(mocks.api.setWorkspaceSeats).toHaveBeenCalledWith('ws1', 3)
  expect(text()).toContain('3 ×')
  await act(async () => land())
  expect(text()).toContain('3 ×')
  expect(text()).not.toContain('Update seats')
})

it('reads the workspace only once the subscription is in when checkout comes back paid', async () => {
  noteNameAfterCheckout('ws1')
  let settle: (summary: object) => void = () => {}
  mocks.api.syncWorkspaceBilling.mockReturnValue(new Promise((resolve) => (settle = resolve)))
  await open('?checkout=success&session_id=cs_1')
  expect(mocks.api.syncWorkspaceBilling).toHaveBeenCalledWith('ws1', 'cs_1')
  expect(mocks.call.mock.calls.map(([key]) => key)).not.toContain('GET /api/workspaces/:id')
  expect(mocks.navigate).toHaveBeenCalledWith('/w/ws1?pane=billing', { replace: true })

  await act(async () => settle({ active: true, plan: 'team', interval: 'month' }))
  expect(text()).toContain('Acme')
  /* asked once for the real name of a workspace the plans dialog made */
  expect(text()).toContain('name it')
})

it('loads the workspace too when the subscription could not be pulled', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.api.syncWorkspaceBilling.mockRejectedValue(new Error('offline'))
  await open('?checkout=success')
  expect(text()).toContain('grace@example.com')
})
