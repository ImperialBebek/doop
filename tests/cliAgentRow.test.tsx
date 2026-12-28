// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CliNativeStatus } from '../src/lib/cliAgents'
import type { CliAgentStatus } from '../shared/api/agentSettings'

const state = vi.hoisted(() => ({
  desktop: false,
  preferences: null as { opencode: CliAgentStatus } | null,
  native: {} as { opencode?: CliNativeStatus },
  connect: vi.fn().mockResolvedValue(undefined),
  set: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'alice' } } }) } }))
vi.mock('../src/lib/shell', () => ({ isDesktopShell: () => state.desktop }))
vi.mock('../src/lib/localAgent', () => ({
  useLocalAgent: () => ({ running: false, agent: null, progress: '', error: '' }),
}))
vi.mock('../src/lib/cliAgents', () => ({
  useCliAgents: () => ({ preferences: state.preferences, native: state.native }),
  shellRunsCliAgent: () => state.desktop,
  refreshCliAgents: async () => ({ preferences: state.preferences, native: state.native }),
  syncCliAgentModels: async () => {},
  connectCliAgent: state.connect,
  setCliAgent: state.set,
  disconnectCliAgent: vi.fn(),
}))
import { CliAgentRow } from '../src/components/CliAgentRow'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
const mount = () => act(async () => root.render(<CliAgentRow agent="opencode" />))
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)

beforeEach(() => {
  state.desktop = false
  state.preferences = { opencode: { enabled: false, model: 'default', models: [], online: false } }
  state.native = {}
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('points a browser at the desktop app while the agent is off', async () => {
  await mount()
  expect(container.textContent).toContain('OpenCode')
  expect(container.textContent).toContain('Desktop app only')
  expect(container.querySelector('a')?.getAttribute('href')).toBe('https://doop.design/download')
  expect(button('Connect')).toBeUndefined()
})

it('shows a browser the agent once it is on, with whether the desktop is there', async () => {
  state.preferences = {
    opencode: { enabled: true, model: 'openai/gpt-5.6', models: ['openai/gpt-5.6'], online: false },
  }
  await mount()
  expect(container.textContent).toContain('offline')
  expect(container.textContent).toContain('gpt-5.6')
})

it('says what a task may touch and connects an installed agent on the desktop', async () => {
  state.desktop = true
  state.native = { opencode: { installed: true, enabled: false, cliVersion: '1.19.6' } }
  await mount()
  expect(container.textContent).toContain('no access to your files or terminal')
  await act(async () => button('Connect')!.click())
  expect(state.connect).toHaveBeenCalledExactlyOnceWith('alice', 'opencode')
})

it('refuses to connect an agent that is not installed, or too old to be locked down', async () => {
  state.desktop = true
  state.native = { opencode: { installed: false, enabled: false } }
  await mount()
  expect(container.textContent).toContain('was not found on this computer')
  await act(async () => button('Connect')!.click())
  expect(state.connect).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Install OpenCode on this computer first.')

  state.native = {
    opencode: { installed: true, enabled: false, outdated: true, cliVersion: '1.2.0', minVersion: '1.19.6' },
  }
  await mount()
  expect(container.textContent).toContain('OpenCode 1.2.0 is older than the 1.19.6 Doop needs')
  await act(async () => button('Connect')!.click())
  expect(state.connect).not.toHaveBeenCalled()
})

it('never asks for an OpenCode upgrade when the desktop could not identify the version', async () => {
  state.desktop = true
  state.native = {
    opencode: { installed: true, enabled: false, outdated: true, cliVersion: null, minVersion: '1.19.6' },
  }
  await mount()
  await act(async () => button('Connect')!.click())
  expect(state.connect).not.toHaveBeenCalled()
  expect(container.textContent).toContain('Doop found OpenCode but could not read its version')
  expect(container.textContent).not.toContain('older than')
  expect(container.textContent).not.toContain('Update OpenCode')

  state.native = {
    opencode: { installed: true, enabled: false, outdated: true, cliVersion: '3.0.0', minVersion: null },
  }
  await mount()
  await act(async () => button('Connect')!.click())
  expect(state.connect).not.toHaveBeenCalled()
  expect(container.textContent).toContain('Update the Doop desktop app')
  expect(container.textContent).not.toContain('Update OpenCode')
})

it.each(['1.19.6', '2.5.1'])('shows the connected version %s once this computer agreed to it', async (cliVersion) => {
  state.desktop = true
  state.preferences = { opencode: { enabled: true, model: 'default', models: ['openai/gpt-5.6'], online: true } }
  state.native = { opencode: { installed: true, enabled: true, cliVersion } }
  await mount()
  expect(container.textContent).toContain(`This computer · OpenCode ${cliVersion}`)
  expect(container.textContent).toContain('OpenCode default')
  expect(button('Connect')).toBeUndefined()
})
