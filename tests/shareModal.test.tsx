// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CanvasMember } from '../shared/api/members'
import type { WorkspaceSummary } from '../shared/types'

const mocks = vi.hoisted(() => ({
  me: 'ada',
  call: vi.fn(),
  navigate: vi.fn(),
  inviteMember: vi.fn(),
  removeMember: vi.fn(),
  moveCanvas: vi.fn(),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/navigate', () => ({ navigate: mocks.navigate }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: mocks.me } } }) } }))
vi.mock('../src/components/WorkspaceModals', () => ({
  PERSONAL_WORKSPACE: 'personal',
  UpgradeModal: ({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) => (
    <button onClick={onClose}>{`plan for ${workspaceId}`}</button>
  ),
}))
vi.mock('../src/lib/api', async (original) => {
  const { inviteMember, removeMember, moveCanvas, call } = mocks
  return { ...(await original<object>()), call, api: { inviteMember, removeMember, moveCanvas } }
})
import { ApiError } from '../src/lib/api'
import { ShareModal } from '../src/components/ShareModal'
import { alertText, button, click, pick, type } from './support/dialogs'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MEMBERS = 'GET /api/canvases/:id/members'
const WORKSPACES = 'GET /api/workspaces'
const FOLDERS = 'GET /api/workspaces/:id/folders'

/* what the server holds: a write changes it, and the dialog shows it by reading it again */
let members: CanvasMember[]
let workspaces: Partial<WorkspaceSummary>[]
let refused: Set<string>
const person = (userId: string, owner = false): CanvasMember => ({
  userId,
  name: userId,
  email: `${userId}@example.com`,
  owner,
})

let host: HTMLDivElement
let root: Root
const onChange = vi.fn()
const onClose = vi.fn()
const render = (canvas: object = {}) =>
  act(async () =>
    root.render(
      withQueries(
        <ShareModal
          canvas={{ id: 'c1', name: 'Launch', ownerId: 'ada', memberIds: ['grace'], ...canvas }}
          onChange={onChange}
          onClose={onClose}
          onCopied={() => {}}
        />,
      ),
    ),
  )
const text = () => document.body.textContent ?? ''
const asked = (key: string) => mocks.call.mock.calls.filter(([route]) => route === key).length

beforeEach(() => {
  for (const fn of [mocks.call, mocks.navigate, mocks.inviteMember, mocks.removeMember, mocks.moveCanvas])
    fn.mockReset()
  onChange.mockReset()
  onClose.mockReset()
  mocks.me = 'ada'
  members = [person('ada', true), person('grace')]
  workspaces = [{ id: 'ws1', name: 'Acme', role: 'member', memberCount: 3, active: true }]
  refused = new Set()
  mocks.call.mockImplementation(async (key: string) => {
    if (refused.has(key)) throw new Error('offline')
    if (key === MEMBERS) return structuredClone(members)
    if (key === WORKSPACES) return { workspaces, billing: { enabled: true } }
    return { folders: [{ id: 'f1', name: 'Board', access: 'none' }] }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('says that the people could not be loaded, and Retry loads all that failed', async () => {
  refused = new Set([MEMBERS, WORKSPACES])
  await render()
  expect(alertText()).toContain('Could not load who can open this canvas.')
  expect(document.querySelectorAll('[role=alert]')).toHaveLength(1)

  refused.clear()
  await click('Retry')
  expect(alertText()).toBeUndefined()
  expect(text()).toContain('grace@example.com')
  expect(text()).toContain('Workspace')
})

it('lists someone invited once the people were read again, and tells the caller', async () => {
  mocks.inviteMember.mockImplementation(async () => {
    members.push(person('joan'))
    return person('joan')
  })
  await render()
  const field = document.querySelector<HTMLInputElement>('input[placeholder^="Invite by email"]')!
  await type(field, ' joan@example.com ')
  await click('Invite')
  expect(mocks.inviteMember).toHaveBeenCalledWith('c1', 'joan@example.com', 'edit')
  expect(onChange).toHaveBeenCalledWith({ memberIds: ['grace', 'joan'] })
  expect(text()).toContain('joan@example.com')
  expect(field.value).toBe('')
})

it('keeps the address and says why when an invite is refused', async () => {
  mocks.inviteMember.mockRejectedValue(new ApiError(404, JSON.stringify({ error: 'no doop account with that email' })))
  await render()
  const field = document.querySelector<HTMLInputElement>('input[placeholder^="Invite by email"]')!
  await type(field, 'joan@example.com')
  await click('Invite')
  expect(text()).toContain('no doop account with that email')
  expect(field.value).toBe('joan@example.com')
  expect(onChange).not.toHaveBeenCalled()
})

it('still says that a change failed when the link was copied meanwhile', async () => {
  let fail: (error: Error) => void = () => {}
  mocks.removeMember.mockReturnValue(new Promise((_, reject) => (fail = reject)))
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })
  await render()
  await click('Remove grace')
  await click('Copy link')
  expect(button('Remove grace').disabled).toBe(true)
  await act(async () => fail(new Error('offline')))
  expect(text()).toContain('removal failed')
})

it('closes when a person leaves, whose canvas it may no longer be to read', async () => {
  mocks.me = 'grace'
  mocks.removeMember.mockImplementation(async () => void refused.add(MEMBERS))
  await render()
  await click('Leave this canvas')
  expect(mocks.removeMember).toHaveBeenCalledWith('c1', 'grace')
  expect(onClose).toHaveBeenCalledOnce()
  expect(mocks.navigate).toHaveBeenCalledWith('/')
})

it('names the folder to a member, and asks nothing about it for a guest of the canvas', async () => {
  await render({ workspaceId: 'ws1', folderId: 'f1' })
  expect(text()).toContain('In Board')

  act(() => root.unmount())
  root = createRoot(host)
  mocks.call.mockClear()
  workspaces = []
  await render({ ownerId: 'joan', workspaceId: 'ws1', folderId: 'f1' })
  expect(asked(WORKSPACES)).toBe(1)
  expect(asked(FOLDERS)).toBe(0)
  expect(alertText()).toBeUndefined()
})

it('offers the plan when moving into a workspace that needs one', async () => {
  mocks.moveCanvas.mockRejectedValue(new ApiError(402, JSON.stringify({ workspaceId: 'ws1', error: 'needs a plan' })))
  await render()
  await pick('Workspace this canvas lives in', 'Acme')
  expect(mocks.moveCanvas).toHaveBeenCalledWith('c1', 'ws1')
  expect(text()).not.toContain('needs a plan')
  await click('plan for ws1')
  expect(() => button('plan for ws1')).toThrow()
  expect(onChange).not.toHaveBeenCalled()
})
