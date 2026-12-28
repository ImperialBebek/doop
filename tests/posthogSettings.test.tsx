// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { posthogIntegration } from '../src/integrations/posthog'
import { setPostHogConnected, useHeatmaps } from '../src/integrations/posthog/heatmaps'
import type { IntegrationsStatus } from '../shared/api/integrations'

const mocks = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  call: mocks.call,
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const status: IntegrationsStatus = { meta: { enabled: false, connected: false } }
const setStatus = vi.fn()
let container: HTMLDivElement
let root: Root
function Settings() {
  const [busy, setBusy] = useState(false)
  const Card = posthogIntegration.SettingsCard
  return (
    <Card
      status={status}
      busy={busy}
      setBusy={setBusy}
      setStatus={setStatus}
      requestDisconnect={vi.fn()}
      showToast={vi.fn()}
    />
  )
}

const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((entry) => entry.textContent === label)!
async function fill(id: string, value: string) {
  const input = document.getElementById(id)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submit() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}

beforeEach(async () => {
  mocks.call.mockReset()
  setStatus.mockClear()
  setPostHogConnected(false)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<Settings />))
  await act(async () => button('Connect').click())
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('locks the instance during project discovery and clears the key on connection', async () => {
  let finish!: (value: unknown) => void
  const connected = { ...status, posthog: { connected: true } }
  mocks.call.mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockResolvedValueOnce(connected)
  await fill('posthog-key', ' example-key ')
  await submit()
  expect(button('EU cloud').disabled).toBe(true)
  expect(mocks.call).toHaveBeenCalledWith('POST /api/integrations/posthog/projects', {
    body: { host: 'us', key: 'example-key' },
  })
  await act(async () => finish({ projects: [{ id: '1', name: 'Demo' }] }))
  await submit()
  expect(mocks.call).toHaveBeenLastCalledWith('POST /api/integrations/posthog/connect', {
    body: { host: 'us', key: 'example-key', projectId: '1' },
  })
  expect(setStatus).toHaveBeenCalledWith(connected)
  expect(document.getElementById('posthog-key')).toBeNull()
  expect(useHeatmaps.getState().connected).toBe(true)
})

it('links to key settings on the instance origin and drops the project when the address changes', async () => {
  await act(async () => button('Self-hosted').click())
  await fill('posthog-host', 'metrics.example/project/1')
  expect(document.querySelector('form a')?.getAttribute('href')).toBe('https://metrics.example/settings/user-api-keys')
  await fill('posthog-key', 'example-key')
  mocks.call.mockResolvedValueOnce({ projects: [{ id: '1', name: 'Demo' }] })
  await submit()
  expect(document.querySelector('[role="combobox"]')).not.toBeNull()
  await fill('posthog-host', 'metrics.example/project/2')
  expect(document.querySelector('[role="combobox"]')).toBeNull()
  await fill('posthog-host', 'http://metrics.example')
  expect(document.querySelector('form a')?.getAttribute('href')).toBeNull()
})
