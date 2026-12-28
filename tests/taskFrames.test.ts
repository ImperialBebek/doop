import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Actor, AgentTask } from '../shared/types'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* a task as each commit stored it */
const savedTasks = vi.hoisted(() => [] as AgentTask[])

/* Tasks go to Postgres and to the room; this test only cares about the
   frames a task remembers, and when it ends. */
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    saveTask: (_rows, _canvasId, task) => void savedTasks.push({ ...task }),
  }),
)

const actions = await import('../server/canvas/actions.ts')
const { transaction } = await import('../server/db/writes/journal.ts')
const { store } = await import('../server/canvas/store.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

/**
 * Clicking a task in the Agents panel flies the camera to where the agent
 * worked. That needs every task — announced or inferred — to remember the
 * frames it edited, most recent last.
 */

const agent: Actor = { name: 'Claude', kind: 'agent', color: '#e5533c' }
let canvasId: string

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  canvasId = store.createCanvas('task frames', 'kevin').id
  savedTasks.length = 0
})

describe('task frames', () => {
  it('an announced task remembers the frames edited while it was open', async () => {
    await actions.setAgentStatus(canvasId, agent, 'Designing the landing page')
    const hero = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hi</h1>' }, agent)!
    const pricing = actions.createFrame(canvasId, { name: 'Pricing', html: '<p>$9</p>' }, agent)!
    const task = (await actions.tasks(canvasId))[0]!
    expect(task.auto).toBeUndefined()
    expect(task.frameIds).toEqual([hero.id, pricing.id])
  })

  it('an inferred task starts with the frame that triggered it', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hi</h1>' }, agent)!
    const task = (await actions.tasks(canvasId))[0]!
    expect(task.auto).toBe(true)
    expect(task.frameIds).toEqual([frame.id])
  })

  it('infers one task for a whole stream, starting with the first chunk', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Hero' }, agent)!
    expect(await actions.tasks(canvasId)).toHaveLength(0)
    actions.appendFrameHtml(frame.id, '<p>Hi</p>', agent, { start: true })
    const [task] = await actions.tasks(canvasId)
    expect(task).toMatchObject({ auto: true, status: 'Designing “Hero”', frameIds: [frame.id] })
    expect(task?.endedAt).toBeUndefined()
    actions.appendFrameHtml(frame.id, '<p>Bye</p>', agent, { done: true })
    expect(await actions.tasks(canvasId)).toMatchObject([{ id: task!.id, endedAt: expect.any(Number) }])
  })

  it('ends an inferred task when the playback of its frame ends, which no request waits for', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    stubEnv('DOOP_WRITE_BOUNDARY', 'throw')
    try {
      actions.startFramePlayback()
      transaction(() => actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hi</h1>' }, agent))
      const [task] = await actions.tasks(canvasId)
      expect(task).toMatchObject({ auto: true, status: 'Designing “Hero”' })
      expect(task?.endedAt).toBeUndefined()

      vi.advanceTimersByTime(5_000)
      expect(await actions.tasks(canvasId)).toMatchObject([{ id: task!.id, endedAt: expect.any(Number) }])
      expect(savedTasks.at(-1)).toMatchObject({ id: task!.id, endedAt: expect.any(Number) })
    } finally {
      unstubAllEnvs()
      vi.useRealTimers()
    }
  })

  it('moves a re-edited frame to the end instead of repeating it', async () => {
    await actions.setAgentStatus(canvasId, agent, 'Polishing')
    const a = actions.createFrame(canvasId, { name: 'A', html: '<p>a</p>' }, agent)!
    const b = actions.createFrame(canvasId, { name: 'B', html: '<p>b</p>' }, agent)!
    actions.updateFrame(a.id, { html: '<p>a2</p>' }, agent)
    expect((await actions.tasks(canvasId))[0]?.frameIds).toEqual([b.id, a.id])
  })

  it('a streamed frame lands on the open task too', async () => {
    await actions.setAgentStatus(canvasId, agent, 'Streaming')
    const frame = actions.createFrame(canvasId, { name: 'Stream' }, agent)!
    actions.appendFrameHtml(frame.id, '<section>one</section>', agent, { start: true })
    expect((await actions.tasks(canvasId))[0]?.frameIds).toEqual([frame.id])
  })

  it('a human editing a frame does not touch the agent task', async () => {
    await actions.setAgentStatus(canvasId, agent, 'Idle')
    const frame = actions.createFrame(canvasId, { name: 'Draft' }, { name: 'kevin', kind: 'user', color: '#000' })!
    actions.updateFrame(frame.id, { html: '<p>x</p>' }, { name: 'kevin', kind: 'user', color: '#000' })
    expect((await actions.tasks(canvasId))[0]?.frameIds).toBeUndefined()
  })
})

describe('a claimed card next to a status task', () => {
  it('records the frame on both open tasks, not just the newest', async () => {
    /* only the role at a card's stage can claim it — that is the resident agent */
    const resident: Actor = { ...agent, name: roleName(DEFAULT_ROLE_ID) }
    await actions.addQueuedCard(canvasId, 'build the hero', 'kevin')
    const [card] = await actions.takeQueuedCardsFor(canvasId, resident.name)
    expect(card?.agentName).toBe(resident.name)
    await actions.setAgentStatus(canvasId, resident, 'Working on the hero')
    const frame = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hi</h1>' }, resident)!
    const tasks = await actions.tasks(canvasId)
    expect(tasks.find((t) => t.id === card?.id)?.frameIds).toEqual([frame.id])
    expect(tasks.find((t) => !t.queuedBy)?.frameIds).toEqual([frame.id])
  })
})

describe('status runs', () => {
  it('keeps the run start once the task log has trimmed its first status', async () => {
    const { agentActivityState } = await import('../shared/agentActivity.ts')
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      await actions.setAgentStatus(canvasId, agent, 'Step 0')
      for (let i = 1; i <= 120; i++) {
        vi.advanceTimersByTime(1000)
        await actions.setAgentStatus(canvasId, agent, `Step ${i}`)
      }
      const tasks = await actions.tasks(canvasId)
      expect(tasks.some((t) => t.status === 'Step 0')).toBe(false)
      expect(agentActivityState('Canvas', tasks)).toMatchObject({
        status: 'Step 120',
        steps: ['Step 118', 'Step 119'],
        startedAt: 1000,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts a new run after the agent cleared its status', async () => {
    await actions.setAgentStatus(canvasId, agent, 'Before')
    await actions.setAgentStatus(canvasId, agent, '')
    await actions.setAgentStatus(canvasId, agent, 'After')
    expect((await actions.tasks(canvasId))[0]?.runStartedAt).toBeUndefined()
  })
})
