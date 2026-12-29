import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import type { LocalHarnessRequest } from '../server/models/localAgentRuns.ts'
import type { AgentTask, TaskFeedback } from '../shared/types.ts'
import { storeTasks, storedFeedback } from './support/persistStandIn.ts'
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
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')
const agent = roleName(DEFAULT_ROLE_ID)

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.signal.mockClear()
})

function start(
  canvasId: string,
  tasks: AgentTask[],
  feedback: TaskFeedback[],
  runHarness: (req: LocalHarnessRequest) => Promise<unknown>,
) {
  storeTasks(canvasId, tasks)
  storedFeedback.splice(0, Infinity, ...feedback)
  mocks.pickModel.mockResolvedValue({ provider: 'claude-local', label: 'Test', userId: 'ann', runHarness })
  onFeedback(canvasId)
}

it('reports just the marked reply when a run fails, keeping its ID on retry even when the list changes', async () => {
  const canvasId = 'feedback-run'
  const replies: TaskFeedback[] = ['Add a footer', 'This should have been blue'].map((text, i) => ({
    id: 'reply-' + i,
    taskId: 'task-' + i,
    canvasId,
    agentName: agent,
    targetAgent: agent,
    from: 'Ann',
    fromUserId: 'ann',
    text,
    at: 1000 - i,
  }))
  const results: { offered: boolean; invalid: boolean; valid: boolean }[] = []
  start(canvasId, [], replies, async ({ execute, prompt, tools }) => {
    const feedback = prompt.includes('Add a footer') ? 2 : 1
    const mark = (n: number) =>
      execute({ type: 'tool_use', id: 'mark-' + n, name: 'mark_correction', input: { feedback: n } })
    const invalid = await mark(feedback + 1)
    const valid = await mark(feedback)
    results.push({
      offered: tools.some((t) => t.name === 'mark_correction'),
      invalid: invalid.is_error === true,
      valid: !valid.is_error,
    })
    return { success: false, text: 'Fixture failure' }
  })
  const correction = {
    id: 'doop-reply-reply-1',
    source: 'user',
    kind: 'correction',
    message: 'This should have been blue',
    refs: { user: 'ann' },
    work_item: { type: 'canvas', id: canvasId },
    context: { task: 'task-1' },
  }
  const corrections = () =>
    mocks.signal.mock.calls.map(([signal]) => signal).filter((signal) => signal.kind === 'correction')
  await vi.waitFor(() => expect(corrections()).toEqual([correction]))
  await actions.retryTaskFeedback('reply-1', 'Ann')
  await vi.waitFor(() => expect(corrections()).toEqual([correction, correction]))
  const expected = { offered: true, invalid: true, valid: true }
  expect(results).toEqual([expected, expected])
})

it('reports tool failures from a stopped card without inventing a correction', async () => {
  const canvasId = 'stopped-run'
  const card: AgentTask = {
    id: 'card',
    agentName: '',
    color: '#000',
    status: 'Update the design',
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: 'ann',
    stage: 0,
  }
  start(canvasId, [card], [], async ({ execute }) => {
    await execute({ type: 'tool_use', id: 'mark', name: 'mark_correction', input: { feedback: 1 } })
    await actions.stopCard(canvasId, card.id, 'Ann')
    return { success: false, text: 'Stopped' }
  })
  await vi.waitFor(() => expect(mocks.signal).toHaveBeenCalledTimes(1))
  expect((await persist.readTask(canvasId, card.id))?.failureReason).toBe('Stopped by Ann.')
  expect(mocks.signal).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'agent', kind: 'tool_failure', tool: 'mark_correction' }),
  )
})

const waiting = (canvasId: string): TaskFeedback => ({
  ...{ id: 'waiting', taskId: 'task', canvasId, agentName: agent, targetAgent: agent },
  ...{ from: 'Ann', fromUserId: 'ann', text: 'Darker', at: 1000 },
})

it('tries a claim again that the database did not take, and runs once it is stored', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const write = vi.spyOn(persist, 'changeFeedback').mockRejectedValueOnce(new Error('database unavailable'))
  const run = vi.fn(async (_req: LocalHarnessRequest) => ({ success: false, text: 'Fixture failure' }))
  start('refused-claim', [], [waiting('refused-claim')], run)
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  expect(run).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(storedFeedback[0]?.failedAt).toBeDefined(), 5_000)
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]?.[0].prompt).toContain('Darker')
})

it('works what it claimed when it cannot look for the rest', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(actions, 'takeAgentCommentsFor').mockRejectedValueOnce(new Error('connection reset'))
  const run = vi.fn(async () => ({ success: false, text: 'Fixture failure' }))
  start('half-claimed-run', [], [waiting('half-claimed-run')], run)
  await vi.waitFor(() => expect(storedFeedback[0]?.failedAt).toBeDefined())
  expect(run).toHaveBeenCalledTimes(1)
})
