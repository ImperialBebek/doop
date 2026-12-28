import { beforeEach, expect, it, vi } from 'vitest'
import type { CliAgentStatus } from '../shared/api/agentSettings'

const mocks = vi.hoisted(() => ({ cliAgents: vi.fn(), setCliAgent: vi.fn(), invoke: vi.fn() }))
vi.mock('../src/lib/api', () => ({ api: { cliAgents: mocks.cliAgents, setCliAgent: mocks.setCliAgent } }))
vi.mock('../src/lib/store', () => ({ useStore: { getState: () => ({ allowanceChanged: () => {} }) } }))

import { readyCliAgents, refreshCliAgents, setCliAgent, syncCliAgentModels, useCliAgents } from '../src/lib/cliAgents'

const status = (change: Partial<CliAgentStatus> = {}): CliAgentStatus => ({
  enabled: true,
  model: 'default',
  models: [],
  online: true,
  ...change,
})
const here = { installed: true, enabled: true }

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(globalThis, { __DOOP_CLI_AGENTS__: ['opencode'], __TAURI__: { core: { invoke: mocks.invoke } } })
  useCliAgents.setState({ preferences: { opencode: status() }, native: { opencode: here } })
  mocks.setCliAgent.mockImplementation(async (_agent: string, change: Partial<CliAgentStatus>) => status(change))
})

it('stores the models a CLI listed without sending the settings it read before asking', async () => {
  let listed!: (native: unknown) => void
  mocks.invoke.mockReturnValue(new Promise((resolve) => (listed = resolve)))
  const syncing = syncCliAgentModels('alice', 'opencode')
  /* the person switches the agent off while the CLI is still listing */
  await setCliAgent('opencode', { enabled: false })
  listed({ ...here, models: ['openai/gpt-5.6'] })
  await syncing
  expect(mocks.setCliAgent.mock.calls).toEqual([
    ['opencode', { enabled: false }],
    ['opencode', { models: ['openai/gpt-5.6'] }],
  ])
})

it('counts an agent ready by this computer alone, whatever the account settings read here say', async () => {
  mocks.cliAgents.mockResolvedValue({ opencode: status({ enabled: false }) })
  mocks.invoke.mockResolvedValue(here)
  await refreshCliAgents('alice')
  /* switched on from a browser since: the server's poll answer decides, not this copy */
  expect(readyCliAgents()).toEqual(['opencode'])
  useCliAgents.setState({ native: { opencode: { ...here, outdated: true } } })
  expect(readyCliAgents()).toEqual([])
})
