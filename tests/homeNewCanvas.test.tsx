// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FolderSummary } from '../shared/folders'
import type { CanvasMeta, WorkspaceSummary } from '../shared/types'

const mocks = vi.hoisted(() => ({ createCanvas: vi.fn(), listFolders: vi.fn(), navigate: vi.fn() }))

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/navigate', () => ({ navigate: mocks.navigate }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: null }) } }))
vi.mock('../src/hooks/use-onboarding', () => ({ useOnboardingAsk: () => ({ pending: false, survey: null }) }))
vi.mock('../src/hooks/use-user-events', () => ({ useUserEvents: () => {} }))
vi.mock('../src/lib/api', () => ({
  api: {
    listCanvases: async () => canvases,
    listWorkspaces: async () => ({ workspaces }),
    listFolders: mocks.listFolders,
    createCanvas: mocks.createCanvas,
    addCard: async () => ({}),
  },
  call: async () => ({}),
  errorMessage: (_: unknown, fallback: string) => fallback,
  paywalledWorkspace: (error: Error) => (error.message === 'no plan' ? 'ws1' : null),
}))
vi.mock('../src/components/AppRail', async (original) => ({ ...(await original<object>()), AppRail: () => null }))
vi.mock('../src/components/NativeAppPromo', () => ({ IosAppPrompt: () => null }))
vi.mock('../src/components/StarCard', () => ({ StarCard: () => null }))
vi.mock('../src/components/FramePreview', () => ({ FramePreview: () => null, FrameThumb: () => null }))
vi.mock('../src/components/HomeHero', () => ({
  HomeHero: ({ actions }: { actions: { onPrompt: (text: string, drafts: number) => void } }) => (
    <button onClick={() => actions.onPrompt('A bike shop', 1)}>Prompt</button>
  ),
}))
vi.mock('../src/components/ImportSources', () => ({
  SourcePicker: ({ onPick }: { onPick: (source: string) => void }) => (
    <button onClick={() => onPick('figma')}>Figma</button>
  ),
}))
vi.mock('../src/components/WorkspaceModals', () => ({
  CreateWorkspaceModal: () => null,
  MoveCanvasModal: () => null,
  UpgradeModal: ({ workspaceId, reason }: { workspaceId: string; reason?: string }) => (
    <div role="dialog">{`Upgrade ${workspaceId}: ${reason}`}</div>
  ),
}))

import { Home } from '../src/pages/Home'
import { click } from './support/dialogs'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const workspaces = [{ id: 'ws1', name: 'Acme', role: 'owner', memberCount: 2, active: true }] as WorkspaceSummary[]
const folder = (id: string, role: FolderSummary['role']) =>
  ({ id, workspaceId: 'ws1', name: id, access: 'edit', role, canvasCount: 1 }) as FolderSummary
const canvas = (name: string, folderId?: string) =>
  ({ id: name, name, workspaceId: 'ws1', folderId, shared: true, createdAt: 1, updatedAt: 1 }) as CanvasMeta
const canvases = [canvas('Loose'), canvas('Filed', 'mine'), canvas('Invited', 'closed')]

let host: HTMLDivElement
let root: Root
const text = () => document.body.textContent ?? ''

async function openHome(search: string) {
  history.replaceState(null, '', `/${search}`)
  await act(async () => root.render(withQueries(<Home />)))
}

beforeEach(() => {
  mocks.listFolders.mockResolvedValue({ folders: [folder('mine', 'edit'), folder('look', 'view')] })
  mocks.createCanvas.mockResolvedValue({ id: 'new', name: 'New' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

async function importFigma() {
  await click('Import')
  await click('Figma')
}

const ways: [string, () => PromiseLike<void>, string][] = [
  ['the New canvas button', () => click('Create a new canvas'), 'Couldn’t create the canvas'],
  ['a prompt', () => click('Prompt'), 'Couldn’t start the canvas'],
  ['an import', importFigma, 'Couldn’t start the import'],
]

it.each(ways)('%s raises the upgrade wall when the workspace has no plan', async (_, make) => {
  mocks.createCanvas.mockRejectedValue(new Error('no plan'))
  await openHome('?scope=ws:ws1')
  await make()
  expect(text()).toContain('Upgrade ws1:')
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it.each(ways)('%s says so when it fails for another reason', async (_, make, message) => {
  mocks.createCanvas.mockRejectedValue(new Error('offline'))
  await openHome('?scope=ws:ws1')
  await make()
  expect(text()).toContain(message)
  expect(text()).not.toContain('Upgrade')
})

it.each([
  ['?scope=ws:ws1/mine', 'mine'],
  ['?scope=ws:ws1/look', undefined],
])('files a prompt’s canvas from %s in a folder only when the person may add there', async (search, folderId) => {
  await openHome(search)
  await click('Prompt')
  expect(mocks.createCanvas).toHaveBeenCalledWith('A bike shop', 'ws1', folderId)
  expect(mocks.navigate).toHaveBeenCalledWith('/c/new')
})

it('lists a canvas in a folder the person cannot open on the workspace’s top level', async () => {
  await openHome('?scope=ws:ws1')
  expect(text()).toContain('Loose')
  expect(text()).toContain('Invited')
  expect(text()).not.toContain('Filed')
})
