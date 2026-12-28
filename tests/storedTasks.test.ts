import { beforeEach, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import { db } from '../server/db/index.ts'
import * as persist from '../server/db/persist.ts'
import { tasks as table } from '../server/db/schema.ts'
import { transaction } from '../server/db/writes/journal.ts'

/* Agent tasks against an embedded Postgres: whoever looks at them reads what the last change stored. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))

const newCanvas = async () => (await transaction(async () => store.createCanvas('Tasks'))).id
const worker = actions.resolveActor({ name: 'Storybook', kind: 'agent', owner: 'Ada' })
let canvasId: string

beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = await newCanvas()
})

it('stores how far an import is at each step', async () => {
  const { id } = await actions.startProgressTask(canvasId, worker, 'Reading the stories', 1)
  expect(await persist.readTask(canvasId, id)).toMatchObject({ progress: { done: 0, total: 1 } })
  await actions.advanceProgressTask(canvasId, id, { status: 'Importing Button', done: 3, total: 12 })
  expect(await persist.readTasks(canvasId)).toMatchObject([
    { status: 'Importing Button', progress: { done: 3, total: 12 } },
  ])
  await actions.finishProgressTask(canvasId, id, { status: 'Imported 12 components' })
  const done = { status: 'Imported 12 components', progress: { done: 12, total: 12 }, endedAt: expect.any(Number) }
  expect(await persist.readTask(canvasId, id)).toMatchObject(done)
})

it('stores when the run a status belongs to began', async () => {
  await actions.setAgentStatus(canvasId, worker, 'Drawing the header')
  await actions.setAgentStatus(canvasId, worker, 'Drawing the footer')
  const [footer, header] = await persist.readTasks(canvasId)
  expect(footer).toMatchObject({ status: 'Drawing the footer', runStartedAt: header!.startedAt })
  expect(header).not.toHaveProperty('runStartedAt')
  expect(header).not.toHaveProperty('progress')
})

it('reads a task on its own canvas only', async () => {
  const card = (await actions.addQueuedCard(canvasId, 'A calmer hero', 'Ada'))!
  expect(await persist.readTask(canvasId, card.id)).toEqual(card)
  expect(await persist.readTask(await newCanvas(), card.id)).toBeUndefined()
})

it('takes a reply to a task that is no longer among the newest', async () => {
  const row = { canvasId, agentName: 'Claude', agentKey: 'mcp:claude', color: '#000', status: 'Drawing', endedAt: 200 }
  await db.insert(table).values(Array.from({ length: 101 }, (_, n) => ({ ...row, id: `step-${n}`, startedAt: n })))
  const newest = await persist.readTasks(canvasId)
  expect(newest).toHaveLength(100)
  expect(newest.map(({ id }) => id)).not.toContain('step-0')
  const reply = await actions.addTaskFeedback(canvasId, 'step-0', 'Ada', 'Darker', 'ada')
  expect(await persist.readWaitingFeedback(canvasId)).toMatchObject([{ id: reply!.id, agentKey: 'mcp:claude' }])
})

it('lists each agent once, under the owner it last worked for, and the unfinished tasks', async () => {
  const row = { canvasId, color: '#000', status: 'Drawing', endedAt: 9 }
  await db.insert(table).values([
    { ...row, id: 'a', agentName: 'Claude', owner: 'Ada', startedAt: 1 },
    { ...row, id: 'b', agentName: 'Claude', owner: 'Ben', startedAt: 3 },
    { ...row, id: 'c', agentName: 'Cursor', owner: 'Ada', startedAt: 2, endedAt: null },
    { ...row, id: 'd', agentName: '', startedAt: 4, endedAt: null, queuedBy: 'Ada' },
    { ...row, id: 'e', agentName: 'Cursor', startedAt: 1, endedAt: null, failedAt: 5 },
  ])
  const empty = await newCanvas()
  const work = await persist.readAgentWork([canvasId, empty])
  expect(work.get(canvasId)!.agents).toEqual([
    { name: 'Claude', owner: 'Ben', lastAt: 3 },
    { name: 'Cursor', owner: 'Ada', lastAt: 2 },
  ])
  expect(work.get(canvasId)!.active.map(({ id }) => id)).toEqual(['d', 'c'])
  expect(work.get(empty)).toEqual({ agents: [], active: [] })
})
