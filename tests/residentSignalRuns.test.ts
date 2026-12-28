import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import type { LocalHarnessRequest } from '../server/models/localAgentRuns.ts'
import type { AgentTask, TaskFeedback } from '../shared/types.ts'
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
  actions.hydrateLogs({
    tasks: new Map([[canvasId, tasks]]),
    feedback: new Map([[canvasId, feedback]]),
    decisions: new Map(),
    proposals: new Map(),
  })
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
    at: 1000 + i,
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
  await actions.retryTaskFeedback(canvasId, 'reply-1', 'Ann')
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
  expect(card.failureReason).toBe('Stopped by Ann.')
  expect(mocks.signal).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'agent', kind: 'tool_failure', tool: 'mark_correction' }),
  )
})
