import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
const mocks = vi.hoisted(() => ({
  wake: vi.fn(),
  online: vi.fn(),
  poll: vi.fn(),
  cancel: vi.fn(),
  save: vi.fn(),
  cli: vi.fn(),
  saveCli: vi.fn(),
}))
vi.mock('../server/accounts/auth.ts', () => ({ isBanned: async () => false }))
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: mocks.wake }))
vi.mock('../server/workspaces/access.ts', () => ({
  canEditCanvas: () => true,
  canvasesFor: async () => [],
  canvasesAllowing: async (_userId: string, ids: string[]) => new Set(ids),
}))
/* the canvas is not theirs: it is open to edit by link */
vi.mock('../server/workspaces/accessReads.ts', () => ({ canvasIdsOpenToEdit: async () => ['canvas'] }))
/* the table says which canvases have work waiting: here, every one */
vi.mock('../server/canvas/actions.ts', () => ({ canvasesWithWaitingWork: async (ids: string[]) => ids }))
vi.mock('../server/canvas/store.ts', () => ({ store: {} }))
vi.mock('../server/models/localAgentPreferences.ts', () => ({
  getLocalAgentPreference: async () => ({ enabled: true, model: 'claude-sonnet-5' }),
  saveLocalAgentPreference: mocks.save,
}))
vi.mock('../server/models/cliAgentPreferences.ts', () => ({
  getCliAgentPreferences: mocks.cli,
  saveCliAgentPreference: mocks.saveCli,
}))
vi.mock('../server/models/localAgentRuns.ts', () => ({ localAgentRuns: mocks }))
import { localAgentRouter } from '../server/models/routes/localAgent.ts'
let server: Server
let origin: string
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 'alice' } as typeof req.user
    next()
  })
  app.use(localAgentRouter)
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', (error) => (error ? reject(error) : resolve()))
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})
beforeEach(() => {
  vi.clearAllMocks()
  mocks.online.mockReturnValue(true)
  mocks.poll.mockReturnValue(null)
  mocks.cli.mockResolvedValue({ opencode: { enabled: false, model: 'default', models: ['openai/gpt-5.6'] } })
  /* as the table does it: the settings sent laid over the row, the rest kept */
  mocks.saveCli.mockImplementation(async (_user: string, _agent: string, changes: object) => ({
    enabled: false,
    model: 'default',
    models: ['openai/gpt-5.6'],
    ...changes,
  }))
})
const poll = () =>
  fetch(`${origin}/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: '12345678-1234-4234-8234-123456789abc' }),
  })
it('does not sweep canvases on repeated idle polls from online desktops', async () => {
  for (let i = 0; i < 3; i++) expect((await poll()).status).toBe(200)
  expect(mocks.wake).not.toHaveBeenCalled()
})
it('wakes queued work when a desktop comes online', async () => {
  mocks.online.mockReturnValueOnce(false)
  expect((await poll()).status).toBe(200)
  await vi.waitFor(() => expect(mocks.wake).toHaveBeenCalledExactlyOnceWith('canvas'))
  await poll()
  expect(mocks.wake).toHaveBeenCalledOnce()
})

it('preserves an in-flight run when changing the selected model', async () => {
  const response = await fetch(origin, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, model: 'claude-opus-5' }),
  })
  expect(response.status).toBe(200)
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith('alice', { enabled: true, model: 'claude-opus-5' })
  expect(mocks.cancel).not.toHaveBeenCalled()
})
it("ends Claude Code's runs, and no other agent's, when the Plan is switched off", async () => {
  const response = await fetch(origin, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, model: 'claude-opus-5' }),
  })
  expect(response.status).toBe(200)
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('alice', 'claude')
})

const deviceId = '12345678-1234-4234-8234-123456789abc'
const post = (path: string, body: unknown, method = 'POST') =>
  fetch(`${origin}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

it('polls only for the agents the account has switched on', async () => {
  await post('/poll', { deviceId, agents: ['claude', 'opencode'] })
  expect(mocks.poll).toHaveBeenLastCalledWith('alice', deviceId, expect.any(Number), ['claude'])
  mocks.cli.mockResolvedValue({ opencode: { enabled: true, model: 'default', models: [] } })
  await post('/poll', { deviceId, agents: ['opencode'] })
  expect(mocks.poll).toHaveBeenLastCalledWith('alice', deviceId, expect.any(Number), ['opencode'])
})

it('answers a desktop whose agents are all off without polling', async () => {
  const response = await post('/poll', { deviceId, agents: ['opencode'] })
  expect(await response.json()).toEqual({ job: null, enabled: false })
  expect(mocks.poll).not.toHaveBeenCalled()
})

it('refuses a poll naming an agent Doop does not know', async () => {
  expect((await post('/poll', { deviceId, agents: ['rm'] })).status).toBe(400)
})

it('saves a CLI agent and answers the row as saved, its stored models kept', async () => {
  const response = await post('/cli/opencode', { enabled: true, model: 'openai/gpt-5.6' }, 'PUT')
  expect(mocks.saveCli).toHaveBeenLastCalledWith('alice', 'opencode', { enabled: true, model: 'openai/gpt-5.6' })
  expect(await response.json()).toEqual({
    enabled: true,
    model: 'openai/gpt-5.6',
    models: ['openai/gpt-5.6'],
    online: true,
  })
  expect(mocks.cancel).not.toHaveBeenCalled()
})

it("stops a CLI agent's runs when it is switched off, and no other agent's", async () => {
  await post('/cli/opencode', { enabled: false, model: 'default' }, 'PUT')
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('alice', 'opencode')
})

it('changes only the CLI agent settings a request sends', async () => {
  mocks.cli.mockResolvedValue({ opencode: { enabled: false, model: 'openai/gpt-5.6', models: [] } })
  await post('/cli/opencode', { models: ['anthropic/claude-sonnet-5'] }, 'PUT')
  expect(mocks.saveCli).toHaveBeenLastCalledWith('alice', 'opencode', { models: ['anthropic/claude-sonnet-5'] })
  expect(mocks.cancel).not.toHaveBeenCalled()
  await post('/cli/opencode', { enabled: true }, 'PUT')
  expect(mocks.saveCli).toHaveBeenLastCalledWith('alice', 'opencode', { enabled: true })
})

it('refuses an unknown CLI agent and a model that is no id', async () => {
  expect((await post('/cli/agy', { enabled: true, model: 'default' }, 'PUT')).status).toBe(400)
  expect((await post('/cli/opencode', { enabled: true, model: '--help' }, 'PUT')).status).toBe(400)
  expect(mocks.saveCli).not.toHaveBeenCalled()
})

it('lists the CLI agents with whether a desktop can run each now', async () => {
  mocks.online.mockReturnValue(false)
  const response = await fetch(`${origin}/cli`)
  expect(await response.json()).toEqual({
    opencode: { enabled: false, model: 'default', models: ['openai/gpt-5.6'], online: false },
  })
})
