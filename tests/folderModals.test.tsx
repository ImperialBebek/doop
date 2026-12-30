// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FolderGrant, FolderSummary } from '../shared/folders'
import type { WorkspaceSummary } from '../shared/types'

const mocks = vi.hoisted(() => ({
  call: vi.fn<(key: string, ...args: unknown[]) => Promise<unknown>>(),
  createFolder: vi.fn(),
  moveCanvasToFolder: vi.fn(),
  setFolderGrant: vi.fn(),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/api', () => {
  const { call, ...api } = mocks
  return { call, api, errorMessage: (_: unknown, fallback: string) => fallback }
})
import { FolderNameModal, FolderShareModal, MoveToFolderModal } from '../src/components/FolderModals'
import { alertText, button, click, pick, type } from './support/dialogs'
import { withQueries } from './support/queries'
import { createQueryClient } from '../src/lib/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FOLDERS = 'GET /api/workspaces/:id/folders'
const FOLDER = 'GET /api/workspaces/:id/folders/:folderId'

/* what the server holds: a write changes it, and the dialog shows it by reading it again */
let grants: FolderGrant[]
let refused: Set<string>
const folder = { id: 'f1', workspaceId: 'ws1', name: 'Design', access: 'view', role: 'edit' } as FolderSummary
const workspace = (role: 'owner' | 'member') =>
  ({ id: 'ws1', name: 'Acme', role, memberCount: 2, active: true }) as WorkspaceSummary

let host: HTMLDivElement
let root: Root
const done = vi.fn()
const onClose = vi.fn()
const render = (dialog: ReactNode) => act(async () => root.render(withQueries(dialog)))
const text = () => document.body.textContent ?? ''
const move = (folderId?: string) => (
  <MoveToFolderModal
    canvas={{ id: 'c1', name: 'Launch', folderId }}
    workspace={workspace('member')}
    onClose={onClose}
    onMoved={done}
  />
)
const share = (role: 'owner' | 'member') => (
  <FolderShareModal workspace={workspace(role)} folder={folder} onClose={onClose} onChanged={done} />
)

beforeEach(() => {
  for (const fn of [...Object.values(mocks), done, onClose]) fn.mockReset()
  grants = []
  refused = new Set()
  mocks.call.mockImplementation(async (key: string) => {
    if (refused.has(key)) throw new Error('offline')
    if (key === FOLDERS) return { folders: [folder] }
    if (key === FOLDER) return { ...folder, grants: structuredClone(grants) }
    if (key === 'GET /api/workspaces/:id') return { members: [{ userId: 'ada', name: 'Ada' }] }
    return { groups: [{ id: 'g1', name: 'Marketing', memberIds: [] }] }
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('hands over a new folder, and keeps its name in the field when it could not be made', async () => {
  mocks.createFolder.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(folder)
  await render(<FolderNameModal workspaceId="ws1" onClose={onClose} onSaved={done} />)
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!
  await type(field, ' Design ')
  await click('Create')
  expect(text()).toContain('Could not create the folder.')
  expect(field.value).toBe(' Design ')
  await click('Create')
  expect(mocks.createFolder).toHaveBeenLastCalledWith('ws1', 'Design', undefined)
  expect(done).toHaveBeenCalledWith(folder)
})

it('moves a canvas to the folder picked', async () => {
  await render(move())
  await pick('Folder', 'Design')
  await click('Move')
  expect(mocks.moveCanvasToFolder).toHaveBeenCalledWith('c1', 'f1')
  expect(done).toHaveBeenCalledWith(folder)
})

it('moves nothing while the folders could not be loaded', async () => {
  refused.add(FOLDERS)
  await render(move('f1'))
  expect(alertText()).toContain('Could not load the folders.')
  expect(button('Move').disabled).toBe(true)
  refused.clear()
  await click('Retry')
  expect(button('Move').disabled).toBe(false)
})

it('names a folder that is gone to the server, which refuses, rather than moving to the top level', async () => {
  await render(move())
  await pick('Folder', 'Design')
  mocks.moveCanvasToFolder.mockRejectedValue(new Error('gone'))
  mocks.call.mockResolvedValue({ folders: [] })
  await click('Move')
  await click('Move')
  expect(mocks.moveCanvasToFolder.mock.calls).toEqual([
    ['c1', 'f1'],
    ['c1', 'f1'],
  ])
  expect(done).not.toHaveBeenCalled()
})

it('shows whom a folder is shared with once it was read again', async () => {
  mocks.setFolderGrant.mockImplementation(async () => {
    grants.push({ principalType: 'user', principalId: 'ada', role: 'edit', name: 'Ada', email: 'ada@example.com' })
  })
  await render(share('owner'))
  await pick('Person or group to share with', 'Ada')
  await click('Add')
  expect(mocks.setFolderGrant).toHaveBeenCalledWith('ws1', 'f1', {
    principalType: 'user',
    principalId: 'ada',
    role: 'edit',
  })
  expect(text()).toContain('ada@example.com')
  expect(done).toHaveBeenCalledOnce()
})

it('says that who sees a folder could not be loaded', async () => {
  refused.add('GET /api/workspaces/:id/groups')
  await render(share('owner'))
  expect(alertText()).toContain('Could not load who sees this folder.')
})

it('says nothing of groups that failed to load elsewhere on a subfolder, which does not list them', async () => {
  const client = createQueryClient()
  const show = (dialog: ReactNode) =>
    act(async () => root.render(<QueryClientProvider client={client}>{dialog}</QueryClientProvider>))
  refused.add('GET /api/workspaces/:id/groups')
  await show(share('owner'))
  expect(alertText()).toContain('Could not load who sees this folder.')
  const inside = { ...folder, id: 'f2', name: 'Icons', parentId: 'f1' }
  await show(
    <FolderShareModal
      key="f2"
      workspace={workspace('owner')}
      folder={inside}
      parent={folder}
      onClose={onClose}
      onChanged={done}
    />,
  )
  expect(text()).toContain('Share “Icons”')
  expect(alertText()).toBeUndefined()
})

it('asks for people and groups only for an admin, who can add them', async () => {
  await render(share('member'))
  expect(mocks.call.mock.calls.map(([key]) => key)).toEqual([FOLDER])
})
