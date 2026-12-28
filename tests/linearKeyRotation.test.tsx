// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linearIntegration } from '../src/integrations/linear'
import type { IntegrationsStatus } from '../shared/api/integrations'

const mocks = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  call: mocks.call,
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
const disconnect = vi.fn()
const setStatus = vi.fn()
const status = {
  linear: { connected: true, personalConnected: true, accountName: 'Alice' },
} as unknown as IntegrationsStatus
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((entry) => entry.textContent === label)!
const input = () => document.querySelector<HTMLInputElement>('input[type="password"]')!

beforeEach(async () => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const Card = linearIntegration.SettingsCard
  await act(async () =>
    root.render(
      <Card
        status={status}
        busy={false}
        setBusy={vi.fn()}
        setStatus={setStatus}
        requestDisconnect={disconnect}
        showToast={vi.fn()}
      />,
    ),
  )
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function enterKey() {
  await act(async () => button('Manage').click())
  await act(async () => button('Replace key').click())
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'lin_api_replacement')
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('lets a connected user cancel replacement without changing the connection', async () => {
  await enterKey()
  await act(async () => button('Cancel').click())
  expect(input()).toBeNull()
  expect(mocks.call).not.toHaveBeenCalled()
  expect(disconnect).not.toHaveBeenCalled()
})

it('saves a replacement without disconnecting and clears the key field', async () => {
  mocks.call.mockResolvedValue(status)
  await enterKey()
  await act(async () =>
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  )
  expect(mocks.call).toHaveBeenCalledExactlyOnceWith('POST /api/integrations/linear/token', {
    body: { token: 'lin_api_replacement' },
  })
  expect(setStatus).toHaveBeenCalledWith(status)
  expect(disconnect).not.toHaveBeenCalled()
  expect(input()).toBeNull()
})

it('keeps the connection and replacement form available after validation fails', async () => {
  mocks.call.mockRejectedValue(new Error('invalid key'))
  await enterKey()
  await act(async () =>
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  )
  expect(document.querySelector('[role="alert"]')).not.toBeNull()
  expect(input().value).toBe('lin_api_replacement')
  expect(setStatus).not.toHaveBeenCalled()
  expect(disconnect).not.toHaveBeenCalled()
})

it('clears an unfinished replacement when closing the modal', async () => {
  await enterKey()
  await act(async () => button('Close').click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await enterKey()
  expect(mocks.call).not.toHaveBeenCalled()
  await act(async () => button('Close').click())
  await act(async () => button('Manage').click())
  await act(async () => button('Replace key').click())
  expect(input().value).toBe('')
})

it('keeps setup details inside the modal until Connect is clicked', async () => {
  const Card = linearIntegration.SettingsCard
  await act(async () =>
    root.render(
      <Card
        status={{ linear: { connected: false, agentConfigured: true } } as unknown as IntegrationsStatus}
        busy={false}
        setBusy={vi.fn()}
        setStatus={setStatus}
        requestDisconnect={disconnect}
        showToast={vi.fn()}
      />,
    ),
  )
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(container.textContent).not.toContain('Install Doop in a Linear workspace')
  expect(input()).toBeNull()
  await act(async () => button('Connect').click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('Workspace members who can delegate to Doop can start these runs.')
  expect(dialog.textContent).toContain('Settings → Security & access')
  expect(button('Install Doop agent')).toBeDefined()
  expect(input()).not.toBeNull()
  expect(mocks.call).not.toHaveBeenCalled()
})
