import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import type { LocalHarnessRequest } from '../server/models/localAgentRuns.ts'
import type { AgentTask } from '../shared/types.ts'
import { storeTasks } from './support/persistStandIn.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

const mocks = vi.hoisted(() => ({ pickModel: vi.fn(), signal: vi.fn() }))
vi.mock('@glassray/signals', () => ({ init: vi.fn(), flush: vi.fn(), signal: mocks.signal }))
vi.mock('../server/models/agentModel.ts', async (load) => ({
  ...(await load<typeof import('../server/models/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

/* Tool registration reads the setting when the resident module is loaded. */
stubEnv('GLASSRAY_API_KEY', 'local-fixture')
afterAll(unstubAllEnvs)
const actions = await import('../server/canvas/actions.ts')
const { onFeedback } = await import('../server/agents/resident.ts')
const persist = await import('../server/db/persist.ts')

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.signal.mockClear()
})

function start(canvasId: string, runHarness: (req: LocalHarnessRequest) => Promise<unknown>) {
  const card: AgentTask = {
    id: `card-${canvasId}`,
    agentName: '',
    color: '#000',
    status: 'Make it darker',
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: 'ann',
    stage: 0,
  }
  storeTasks(canvasId, [card])
  mocks.pickModel.mockResolvedValue({ provider: 'claude-local', label: 'Test', userId: 'ann', runHarness })
  onFeedback(canvasId)
  return () => persist.readTask(canvasId, card.id)
}

it('reports tool failures from a stopped card', async () => {
  const canvasId = 'stopped-run'
  const stored = start(canvasId, async ({ execute }) => {
    await execute({ type: 'tool_use', id: 'read', name: 'get_frame_html', input: { frame_id: 'nope' } })
    await actions.stopCard(canvasId, `card-${canvasId}`, 'Ann')
    return { success: false, text: 'Stopped' }
  })
  await vi.waitFor(() => expect(mocks.signal).toHaveBeenCalledTimes(1))
  expect((await stored())?.failureReason).toBe('Stopped by Ann.')
  expect(mocks.signal).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'agent', kind: 'tool_failure', tool: 'get_frame_html' }),
  )
})

it('tries a claim again that the database did not take, and runs once it is stored', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const write = vi.spyOn(persist, 'changeWork').mockRejectedValueOnce(new Error('database unavailable'))
  const run = vi.fn(async (_req: LocalHarnessRequest) => ({ success: false, text: 'Fixture failure' }))
  const stored = start('refused-claim', run)
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  expect(run).not.toHaveBeenCalled()
  await vi.waitFor(async () => expect((await stored())?.failedAt).toBeDefined(), 5_000)
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]?.[0].prompt).toContain('Make it darker')
})

it('works what it claimed when it cannot look for the rest', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(actions, 'takeAgentCommentsFor').mockRejectedValueOnce(new Error('connection reset'))
  const run = vi.fn(async () => ({ success: false, text: 'Fixture failure' }))
  const stored = start('half-claimed-run', run)
  await vi.waitFor(async () => expect((await stored())?.failedAt).toBeDefined())
  expect(run).toHaveBeenCalledTimes(1)
})
