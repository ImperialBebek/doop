// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceSummary } from '../shared/types'

const api = vi.hoisted(() => ({ createWorkspace: vi.fn(), workspaceCheckout: vi.fn() }))
const call = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/api')>()),
  api,
  call,
}))
vi.mock('../src/lib/auth', () => ({
  authClient: { useSession: () => ({ data: { user: { id: 'alice', name: 'Alice Doe', email: 'alice@test.dev' } } }) },
}))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/navigate', () => ({ navigate }))
import { PLANS } from '../shared/billing'
import { UpgradeModal } from '../src/components/WorkspaceModals'
import { takeNameAfterCheckout } from '../src/lib/upgrade'
import { alertText } from './support/dialogs'
import { withQueries } from './support/queries'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * "Upgrade to Pro" from anywhere: the modal opened without a workspace
 * names a new one and pays for it, or says the account is already on Pro.
 */

let root: Root
let container: HTMLDivElement
const assign = vi.fn()
/* what the server holds; making a workspace adds to it */
let held: WorkspaceSummary[]
let refused: Set<string>
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  held = []
  refused = new Set()
  call.mockImplementation(async (key: string, input?: { id: string }) => {
    if (refused.has(key)) throw new Error('offline')
    if (key === 'GET /api/billing/plans') return { enabled: true, plans: PLANS, intervals: ['month', 'year'] }
    if (key === 'GET /api/workspaces') return { workspaces: [...held], billing: { enabled: true } }
    return { ...held.find((w) => w.id === input?.id), members: [] }
  })
  api.createWorkspace.mockImplementation(async (name: string) => {
    const made = workspace({ id: 'new', name })
    held.push(made)
    return made
  })
  Object.defineProperty(window, 'location', {
    value: Object.assign(new URL(window.location.href), { assign }),
    configurable: true,
  })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

function workspace(over: Partial<WorkspaceSummary>): WorkspaceSummary {
  return {
    id: 'ws1',
    name: 'Acme',
    ownerId: 'alice',
    role: 'owner',
    status: 'inactive',
    active: false,
    seatsBought: 1,
    memberCount: 1,
    ...over,
  } as WorkspaceSummary
}

function button(label: string) {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
}

it('makes a workspace for someone who has none at checkout, to be named once paid', async () => {
  api.workspaceCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/x' })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))

  expect(document.body.textContent).toContain('Upgrade to Pro')
  expect(document.body.textContent).toContain('Compare all features')
  expect(document.querySelector('input[aria-label="Workspace name"]')).toBeNull()

  /* seats are picked up front: two more than the one person there is */
  const more = document.querySelector<HTMLButtonElement>('button[aria-label="More seats"]')!
  expect(more.classList).toContain('ph-no-rageclick')
  expect(document.querySelector('button[aria-label="Fewer seats"]')!.classList).toContain('ph-no-rageclick')
  expect(document.querySelector('input[aria-label="Seats"]')!.closest('.ph-no-rageclick')).toBeNull()
  await act(async () => more.click())
  await act(async () => more.click())
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Seats"]')!.value).toBe('3')
  expect(document.body.textContent).toContain('seats × $20')
  expect(document.body.textContent).toContain('$60 per month')

  await act(async () => button('Continue to checkout')!.click())
  expect(api.createWorkspace).toHaveBeenCalledWith('Alice’s workspace')
  expect(api.workspaceCheckout).toHaveBeenCalledWith('new', 'month', 3)
  expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/x')
  /* the Workspace page asks for the real name when checkout comes back paid, once */
  expect(takeNameAfterCheckout('new')).toBe(true)
  expect(takeNameAfterCheckout('new')).toBe(false)
})

it('pays for a workspace of theirs that never got a plan instead of making another', async () => {
  held = [workspace({})]
  api.workspaceCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/y' })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))

  expect(document.querySelector('input[aria-label="Workspace name"]')).toBeNull()
  await act(async () => button('Continue to checkout')!.click())
  expect(api.createWorkspace).not.toHaveBeenCalled()
  expect(api.workspaceCheckout).toHaveBeenCalledWith('ws1', 'month', 1)
})

it('says who is already on Pro, and sends them to billing', async () => {
  held = [workspace({ status: 'active', active: true, plan: 'team' })]
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))

  expect(document.body.textContent).toContain('You’re on Pro through Acme.')
  expect(button('Continue to checkout')).toBeUndefined()
  await act(async () => button('Manage billing')!.click())
  expect(navigate).toHaveBeenCalledWith('/w/ws1?pane=billing')
})

it('leaves a canceled workspace alone and makes a new one, since reactivating bills its old team', async () => {
  held = [workspace({ status: 'canceled', active: false, plan: 'team', memberCount: 6 })]
  api.workspaceCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/z' })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))

  await act(async () => button('Continue to checkout')!.click())
  expect(api.createWorkspace).toHaveBeenCalled()
  expect(api.workspaceCheckout).toHaveBeenCalledWith('new', 'month', 1)
})

it('pays for the workspace a failed checkout made when it is tried again', async () => {
  api.workspaceCheckout.mockRejectedValueOnce(new Error('offline'))
  api.workspaceCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/again' })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))
  await act(async () => button('Continue to checkout')!.click())
  expect(assign).not.toHaveBeenCalled()
  await act(async () => button('Continue to checkout')!.click())
  expect(api.createWorkspace).toHaveBeenCalledTimes(1)
  expect(api.workspaceCheckout).toHaveBeenLastCalledWith('new', 'month', 1)
  expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/again')
})

it('does not check out on a list that could not be read again, which may miss the workspace just made', async () => {
  api.workspaceCheckout.mockImplementation(async () => {
    refused.add('GET /api/workspaces')
    throw new Error('offline')
  })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))
  await act(async () => button('Continue to checkout')!.click())
  expect(alertText()).toContain('Could not load the plan details.')
  expect(button('Continue to checkout')!.disabled).toBe(true)
  refused.clear()
  await act(async () => button('Retry')!.click())
  expect(button('Continue to checkout')!.disabled).toBe(false)
  await act(async () => button('Continue to checkout')!.click())
  expect(api.createWorkspace).toHaveBeenCalledTimes(1)
})

it('stays busy once checkout has opened, until the browser has left', async () => {
  api.workspaceCheckout.mockResolvedValue({ url: 'https://checkout.stripe.test/x' })
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))
  await act(async () => button('Continue to checkout')!.click())
  expect(assign).toHaveBeenCalledTimes(1)
  expect(button('Continue to checkout')).toBeUndefined()
})

it('says that the plans could not be loaded, and Retry loads them', async () => {
  refused.add('GET /api/billing/plans')
  await act(async () => root.render(withQueries(<UpgradeModal onClose={() => {}} />)))
  expect(alertText()).toContain('Could not load the plan details.')
  expect(button('Continue to checkout')!.disabled).toBe(true)
  refused.clear()
  await act(async () => button('Retry')!.click())
  expect(alertText()).toBeUndefined()
  expect(button('Continue to checkout')!.disabled).toBe(false)
})
