import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask } from '../shared/types.ts'
import type { AgentTurnRequest } from '../server/models/agentModel.ts'
import { finishCard, retryCard } from './support/cards.ts'
import { storeTasks } from './support/persistStandIn.ts'

const mocks = vi.hoisted(() => ({ pickModel: vi.fn() }))

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/models/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/models/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)
const CANVAS = 'canvas-stop'

function card(id: string): AgentTask {
  return {
    id,
    agentName: '',
    color: '#000',
    status: `card ${id}`,
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: 'ann',
    stage: 0,
  }
}

function seed(tasks: AgentTask[]) {
  storeTasks(CANVAS, tasks)
}

const cardById = async (id: string) => (await persist.readTasks(CANVAS)).find((t) => t.id === id)!

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.pickModel.mockReset()
})

describe('stopping a card', () => {
  it('pauses a running card with who stopped it, and Retry starts it over', async () => {
    seed([card('c1')])
    await actions.takeQueuedCardsFor(CANVAS, AGENT)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect(await cardById('c1')).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect((await cardById('c1')).failedAt).toBeTypeOf('number')

    await retryCard(CANVAS, 'c1', 'Bob')
    expect((await cardById('c1')).failedAt).toBeUndefined()
    expect((await cardById('c1')).agentName).toBe('')
  })

  it('leaves a finished card alone', async () => {
    seed([card('c1')])
    await finishCard(CANVAS, 'c1')
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect((await cardById('c1')).failedAt).toBeUndefined()
  })

  it('is never handed down the pipeline by the run that was working it', async () => {
    seed([{ ...card('c1'), pipeline: [DEFAULT_ROLE_ID, DEFAULT_ROLE_ID] }])
    await actions.takeQueuedCardsFor(CANVAS, AGENT)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await actions.advanceCard(CANVAS, 'c1', { name: AGENT, kind: 'agent', color: '#000' })
    expect(await cardById('c1')).toMatchObject({ stage: 0, failureReason: 'Stopped by Bob.' })
  })
})

/** A model turn that ends only when the run lets go of it. */
const untilAborted = (req: AgentTurnRequest) =>
  new Promise<never>((_, reject) => {
    req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })

describe('a run whose card is stopped', () => {
  it('aborts the model turn in flight and does not complete the card', async () => {
    seed([card('c1')])
    let signal: AbortSignal | undefined
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const run = vi.fn(
      (req: AgentTurnRequest) =>
        new Promise((_, reject) => {
          signal = req.signal
          req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          started()
        }),
    )
    mocks.pickModel.mockResolvedValue({ provider: 'anthropic', label: 'Test', userId: 'ann', run })

    const resident = await import('../server/agents/resident.ts')
    resident.onFeedback(CANVAS)
    await running
    expect((await cardById('c1')).agentName).toBe(AGENT)

    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await vi.waitFor(() => expect(signal?.aborted).toBe(true))
    /* the run lets go: the agent's status clears, the card stays stopped */
    await vi.waitFor(async () =>
      expect((await persist.readTasks(CANVAS)).some((t) => t.agentName === AGENT && !t.queuedBy && !t.endedAt)).toBe(
        false,
      ),
    )
    expect(run).toHaveBeenCalledTimes(1)
    expect(await cardById('c1')).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect((await cardById('c1')).endedAt).toBeUndefined()
  })

  it('drops the model turn once all of its cards are stopped, not before', async () => {
    seed([card('c1'), card('c2')])
    const run = vi.fn(untilAborted)
    mocks.pickModel.mockResolvedValue({ provider: 'anthropic', label: 'Test', userId: 'ann', run })
    const resident = await import('../server/agents/resident.ts')
    resident.onFeedback(CANVAS)
    await vi.waitUntil(() => run.mock.calls.length === 1)
    const signal = run.mock.calls[0]![0].signal!

    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect(signal.aborted).toBe(false)
    await actions.stopCard(CANVAS, 'c2', 'Bob')
    expect(signal.aborted).toBe(true)
    expect(await cardById('c2')).toMatchObject({ failureReason: 'Stopped by Bob.' })
  })

  it('works on a card that was stopped and retried just before the run took it', async () => {
    seed([card('c1')])
    const run = vi.fn(untilAborted)
    let choose = () => {}
    const chosen = new Promise<void>((resolve) => (choose = resolve))
    mocks.pickModel.mockImplementation(async () => {
      await chosen
      return { provider: 'anthropic', label: 'Test', userId: 'ann', run }
    })
    const resident = await import('../server/agents/resident.ts')
    resident.onFeedback(CANVAS)
    await vi.waitUntil(() => mocks.pickModel.mock.calls.length === 1)
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await retryCard(CANVAS, 'c1', 'Bob')
    choose()
    await vi.waitUntil(() => run.mock.calls.length === 1)
    expect(run.mock.calls[0]![0].signal!.aborted).toBe(false)

    /* and one stopped after that is let go of */
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    expect(run.mock.calls[0]![0].signal!.aborted).toBe(true)
  })

  it('stays stopped when Retry lands before the stopped run has let go', async () => {
    seed([card('c1')])
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    let finishTool!: () => void
    const pendingTool = new Promise<void>((resolve) => (finishTool = resolve))
    /* the first run is a harness still waiting on a tool call when it is
       stopped; the retried card's run never returns */
    const runHarness = vi
      .fn()
      .mockImplementationOnce(async (req: { signal?: AbortSignal }) => {
        started()
        await new Promise((resolve) => req.signal?.addEventListener('abort', resolve))
        await pendingTool
        return { success: false, text: 'Task stopped.' }
      })
      .mockImplementation(() => new Promise(() => {}))
    mocks.pickModel.mockResolvedValue({
      provider: 'claude-local',
      label: 'Test',
      userId: 'ann',
      runHarness,
      run: vi.fn(),
    })

    const resident = await import('../server/agents/resident.ts')
    resident.onFeedback(CANVAS)
    await running
    await actions.stopCard(CANVAS, 'c1', 'Bob')
    await vi.waitFor(() => expect(runHarness.mock.calls[0]?.[0].signal.aborted).toBe(true))
    await retryCard(CANVAS, 'c1', 'Bob')
    finishTool()

    /* the retried card is picked up afresh instead of failed by the old run */
    await vi.waitFor(() => expect(runHarness).toHaveBeenCalledTimes(2))
    expect((await cardById('c1')).failedAt).toBeUndefined()
  })
})
