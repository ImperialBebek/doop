// @vitest-environment happy-dom
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FolderSummary } from '../shared/folders'
import type { CanvasMeta, WorkspaceSummary } from '../shared/types'
import type { UserEvent } from '../shared/userEvents'

const mocks = vi.hoisted(() => ({
  call: vi.fn<(key: string, ...args: unknown[]) => Promise<unknown>>(),
  onEvent: undefined as undefined | ((event: UserEvent) => void),
  pruneTabs: vi.fn(),
  api: { renameCanvas: vi.fn(), deleteFolder: vi.fn(), deleteCanvas: vi.fn(), createFolder: vi.fn() },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: null }) } }))
vi.mock('../src/lib/desktop', async (original) => ({ ...(await original<object>()), pruneTabs: mocks.pruneTabs }))
vi.mock('../src/hooks/use-onboarding', () => ({ useOnboardingAsk: () => ({ pending: false, survey: null }) }))
vi.mock('../src/hooks/use-user-events', () => ({
  useUserEvents: (onEvent: (event: UserEvent) => void) => {
    mocks.onEvent = onEvent
  },
}))
vi.mock('../src/lib/api', async (original) => ({ ...(await original<object>()), call: mocks.call, api: mocks.api }))
vi.mock('../src/components/NativeAppPromo', () => ({ IosAppPrompt: () => null, NativeAppCard: () => null }))
vi.mock('../src/components/StarCard', () => ({ StarCard: () => null }))
vi.mock('../src/components/DashShell', () => ({ AccountMenu: () => null }))
vi.mock('../src/components/HomeHero', () => ({ HomeHero: () => null }))
vi.mock('../src/components/FramePreview', () => ({ FramePreview: () => null, FrameThumb: () => null }))

import { AppRail } from '../src/components/AppRail'
import { createQueryClient } from '../src/lib/queries'
import { Home } from '../src/pages/Home'
import { button, choose, click, type } from './support/dialogs'
import './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* what the server holds: a write changes it, and Home and the rail show it by reading it again */
let canvases: CanvasMeta[]
let workspaces: WorkspaceSummary[]
let folders: FolderSummary[]
let offline: boolean
const canvas = (id: string, name: string) =>
  ({ id, name, ownerId: 'ada', createdAt: 1, updatedAt: 1, agents: [{ name: `${name} agent` }] }) as CanvasMeta
const workspace = (id: string, name: string) =>
  ({ id, name, role: 'owner', memberCount: 2, active: true }) as WorkspaceSummary
const folder = (id: string, name: string, parentId?: string) =>
  ({
    id,
    workspaceId: 'ws1',
    name,
    parentId,
    access: 'edit',
    role: 'edit',
    manage: true,
    canvasCount: 0,
  }) as FolderSummary

let host: HTMLDivElement
let root: Root
let client: QueryClient
const show = (page: React.ReactNode) =>
  act(async () => root.render(<QueryClientProvider client={client}>{page}</QueryClientProvider>))
const openHome = (search = '') => {
  history.replaceState(null, '', `/${search}`)
  return show(<Home key={search} />)
}
const rail = () => document.querySelector('aside')?.textContent ?? ''
const page = () => document.querySelector('aside')?.nextElementSibling?.textContent ?? ''
const alerts = () => [...document.querySelectorAll('[role=alert]')].map((el) => el.textContent)

beforeEach(() => {
  mocks.call.mockReset()
  mocks.pruneTabs.mockReset()
  offline = false
  canvases = [canvas('c1', 'Launch')]
  workspaces = [workspace('ws1', 'Acme')]
  folders = [folder('f1', 'Design'), folder('f2', 'Icons', 'f1')]
  mocks.call.mockImplementation(async (key: string) => {
    if (offline) throw new Error('offline')
    if (key === 'GET /api/canvases') return structuredClone(canvases)
    if (key === 'GET /api/workspaces') return { workspaces: structuredClone(workspaces) }
    if (key === 'GET /api/workspaces/:id/folders') return { folders: structuredClone(folders) }
    return {}
  })
  client = createQueryClient()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

it('says that the lists could not be loaded, on the page and in the rail, and loads them on Retry', async () => {
  offline = true
  await openHome()
  expect(alerts()).toEqual([
    expect.stringContaining('Could not load the sidebar.'),
    expect.stringContaining('Could not load your canvases and workspaces.'),
  ])
  /* neither as if there were none, nor as if they were still on their way */
  expect(page()).not.toContain('Start your first canvas')
  expect(document.querySelector('[data-slot=skeleton]')).toBeNull()
  offline = false
  /* the two share their lists, so one Retry does for both */
  await click('Retry')
  expect(alerts()).toEqual([])
  expect(rail()).toContain('Acme')
  expect(page()).toContain('Launch')
})

it('says on the page that only the workspaces could not be loaded: the rail may be folded away', async () => {
  const answer = mocks.call.getMockImplementation()!
  mocks.call.mockImplementation((key, ...args) =>
    key === 'GET /api/workspaces' ? Promise.reject(new Error('offline')) : answer(key, ...args),
  )
  localStorage.setItem('doop-rail', 'narrow')
  await openHome()
  localStorage.removeItem('doop-rail')
  expect(alerts()).toEqual([expect.stringContaining('Could not load your canvases and workspaces.')])
  expect(page()).toContain('Launch')
})

it('draws the rail’s rows at once on the next page, from what the last one loaded', async () => {
  await openHome('?scope=ws:ws1')
  mocks.call.mockReturnValue(new Promise(() => {}))
  await show(<AppRail active="ws:ws1" />)
  for (const row of ['Acme', 'Design', 'Launch agent']) expect(rail()).toContain(row)
})

it('shows a new name on the page and in the rail', async () => {
  await openHome()
  mocks.api.renameCanvas.mockImplementation(async (_: string, name: string) => {
    canvases = [canvas('c1', name)]
  })
  await choose('Actions for Launch', 'Rename…')
  await type(document.querySelector<HTMLInputElement>('input[aria-label="Canvas name"]')!, 'Landing')
  await click('Save')
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(page()).toContain('Landing')
  expect(rail()).toContain('Landing agent')
})

it('opens a workspace and a folder made since the lists were last read', async () => {
  await openHome('?scope=ws:ws1')
  workspaces.push(workspace('ws2', 'Beta'))
  folders.push(folder('f3', 'Photos'))
  await show(null)
  await openHome('?scope=ws:ws2')
  expect(location.search).toContain('ws2')
  await show(null)
  await openHome('?scope=ws:ws1/f3')
  expect(decodeURIComponent(location.search)).toBe('?scope=ws:ws1/f3')
})

it('falls back from a folder or workspace that is gone', async () => {
  await openHome('?scope=ws:ws1/gone')
  expect(decodeURIComponent(location.search)).toBe('?scope=ws:ws1')
  await openHome('?scope=ws:gone')
  expect(location.search).toBe('')
})

it('stays in a workspace whose list could not be loaded', async () => {
  offline = true
  await openHome('?scope=ws:ws1/f1')
  expect(decodeURIComponent(location.search)).toBe('?scope=ws:ws1/f1')
})

it('opens the folder a new one was made in, and the parent of one that was deleted', async () => {
  await openHome('?scope=ws:ws1/f1')
  mocks.api.createFolder.mockImplementation(async () => {
    folders.push(folder('f3', 'Photos', 'f1'))
    return folder('f3', 'Photos', 'f1')
  })
  await click('New folder')
  await type(document.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!, 'Photos')
  await click('Create')
  expect(decodeURIComponent(location.search)).toBe('?scope=ws:ws1/f3')

  mocks.api.deleteFolder.mockImplementation(async () => {
    folders = folders.filter((f) => f.id !== 'f3')
  })
  await choose('Actions for the folder Photos', 'Delete')
  await click('Delete folder')
  expect(decodeURIComponent(location.search)).toBe('?scope=ws:ws1/f1')
})

it('keeps what could not be deleted, and says so', async () => {
  mocks.api.deleteCanvas.mockRejectedValue(new Error('offline'))
  await openHome()
  await choose('Actions for Launch', 'Delete')
  await click('Delete canvas')
  expect(document.body.textContent).toContain('Couldn’t delete the canvas')
  expect(page()).toContain('Launch')
})

it('closes the tabs of canvases that are gone only by a list just read', async () => {
  await openHome()
  expect(mocks.pruneTabs).toHaveBeenLastCalledWith(new Set(['c1']))
  canvases.push(canvas('c2', 'Made since'))
  await show(null)
  mocks.pruneTabs.mockClear()
  await openHome()
  expect(mocks.pruneTabs.mock.calls).toEqual([[new Set(['c1', 'c2'])]])
})

it('reads again on a change elsewhere that a first load may have missed', async () => {
  const answers: ((list: CanvasMeta[]) => void)[] = []
  const answer = mocks.call.getMockImplementation()!
  mocks.call.mockImplementation((key, ...args) =>
    key === 'GET /api/canvases' && answers.length === 0
      ? new Promise((resolve) => answers.push(resolve))
      : answer(key, ...args),
  )
  await openHome()
  canvases.push(canvas('c2', 'Shared'))
  await act(async () => mocks.onEvent?.({ type: 'canvases' }))
  await act(async () => answers[0]?.([canvas('c1', 'Launch')]))
  expect(page()).toContain('Shared')
  expect(button('Actions for Shared')).toBeTruthy()
})
