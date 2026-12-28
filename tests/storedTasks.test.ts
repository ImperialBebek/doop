import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import { STORYBOOK_WORKER } from '../shared/storybookSource.ts'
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
const worker = actions.resolveActor({ name: STORYBOOK_WORKER, kind: 'agent', owner: 'Ada' })
let canvasId: string
/** the tasks the room heard of */
let told: string[]

beforeEach(async () => {
  told = []
  actions.wire(
    (_canvasId, message) => void (message.type === 'task' && told.push(message.task.status)),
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

const claude = (key: string) => actions.resolveActor({ name: 'Claude', kind: 'agent', agentKey: `mcp:${key}` })
const shown = async () => (await persist.readTasks(canvasId)).map(({ status, endedAt }) => [status, !!endedAt])

it('ends the status before a new one, and only that agent’s', async () => {
  await actions.setAgentStatus(canvasId, claude('ben'), 'Reading the brief')
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the footer')
  expect(new Map((await shown()) as [string, boolean][])).toEqual(
    new Map([
      ['Drawing the footer', false],
      ['Drawing the header', true],
      ['Reading the brief', false],
    ]),
  )
  expect(await actions.hasAnnouncedTask(canvasId, claude('ada'))).toBe(true)
  await actions.setAgentStatus(canvasId, claude('ada'), '')
  expect(await actions.hasAnnouncedTask(canvasId, claude('ada'))).toBe(false)
  expect(await actions.hasAnnouncedTask(canvasId, claude('ben'))).toBe(true)
})

it('leaves a card open when its agent says something else', async () => {
  const card = (await actions.addQueuedCard(canvasId, 'A calmer hero', 'Ada', ['doop'], [], 'ada'))!
  const doop = actions.resolveActor({ name: 'Doop', kind: 'agent' })
  await actions.takeQueuedCardsFor(canvasId, 'Doop', 'ada')
  await actions.setAgentStatus(canvasId, doop, 'Drawing the hero')
  await actions.setAgentStatus(canvasId, doop, '')
  expect((await persist.readTask(canvasId, card.id))!.endedAt).toBeUndefined()
  expect(await actions.hasAnnouncedTask(canvasId, doop)).toBe(true)
})

const draw = (name: string, actor = claude('ada')) => actions.createFrame(canvasId, { name, html: '<p>Hi</p>' }, actor)!

it('stores the task a frame starts with the frame, and nothing when that is undone', async () => {
  await expect(
    transaction(async () => {
      draw('Hero')
      throw new Error('undone')
    }),
  ).rejects.toThrow('undone')
  expect(await shown()).toEqual([])

  const [hero, pricing] = await transaction(async () => [draw('Hero'), draw('Pricing')])
  const [task, ...others] = await persist.readTasks(canvasId)
  expect(task).toMatchObject({ status: 'Designing “Hero”', auto: true, frameIds: [hero!.id, pricing!.id] })
  expect(others).toEqual([])
  expect(await actions.hasAnnouncedTask(canvasId, claude('ada'))).toBe(false)
})

it('stores no task when Postgres refuses the frame it goes with', async () => {
  const refusal = Object.assign(new Error('out of range'), { severity: 'ERROR', code: '22003' })
  vi.spyOn(db, 'transaction').mockRejectedValueOnce(refusal)
  await expect(transaction(async () => draw('Hero'))).rejects.toThrow()
  expect(await shown()).toEqual([])
  expect(told).toEqual([])
})

/** Postgres takes the next transaction, but the connection is cut before it says so. */
function loseNextAnswer() {
  const run = db.transaction.bind(db)
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    await run(work)
    throw new Error('Connection terminated unexpectedly')
  })
}

it('tells the room of a frame’s task also when the answer to its commit got lost', async () => {
  loseNextAnswer()
  await transaction(async () => draw('Hero'))
  expect(await shown()).toEqual([['Designing “Hero”', false]])
  expect(told).toEqual(['Designing “Hero”'])
})

it('starts one task, and tells the room, when the answer to it got lost', async () => {
  loseNextAnswer()
  const { id } = await actions.startProgressTask(canvasId, worker, 'Reading the stories', 4)
  loseNextAnswer()
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  const [status, job, ...others] = await persist.readTasks(canvasId)
  expect([status!.status, job!.id]).toEqual(['Drawing the header', id])
  expect(others).toEqual([])
  expect(told).toEqual(['Reading the stories', 'Drawing the header'])
})

it('starts and ends the task of a frame streamed in one operation', async () => {
  await transaction(async () => {
    const frame = actions.createFrame(canvasId, { name: 'Hero' }, claude('ada'))!
    actions.appendFrameHtml(frame.id, '<p>Hi</p>', claude('ada'), { start: true, done: true })
  })
  expect(await shown()).toEqual([['Designing “Hero”', true]])
})

it('opens a status that a timeout ended again with the next frame', async () => {
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  await actions.endAgentTasks(canvasId, claude('ada'), Date.now())
  expect(await shown()).toEqual([['Drawing the header', true]])
  const frame = await transaction(async () => draw('Hero'))
  const [task, ...others] = await persist.readTasks(canvasId)
  expect(task).toMatchObject({ status: 'Drawing the header', frameIds: [frame.id] })
  expect(task).not.toHaveProperty('endedAt')
  expect(others).toEqual([])
})

it('ends a job that went silent as failed, and leaves out a step that comes later', async () => {
  const { id } = await actions.startProgressTask(canvasId, worker, 'Reading the stories', 4)
  await actions.endAgentTasks(canvasId, worker, Date.now())
  await actions.advanceProgressTask(canvasId, id, { done: 2 })
  const status = `${STORYBOOK_WORKER} was interrupted by a stalled job — start it again`
  const stalled = { status, failureReason: status, failedAt: expect.any(Number), endedAt: expect.any(Number) }
  expect(await persist.readTask(canvasId, id)).toMatchObject({ ...stalled, progress: { done: 0, total: 4 } })
})

it('keeps every frame of steps that arrive together', async () => {
  const { id } = await actions.startProgressTask(canvasId, worker, 'Importing', 3)
  await Promise.all(
    ['a', 'b', 'c'].map((frameId, n) => actions.advanceProgressTask(canvasId, id, { frameId, done: n + 1 })),
  )
  const task = (await persist.readTask(canvasId, id))!
  expect([...task.frameIds!].sort()).toEqual(['a', 'b', 'c'])
  expect(task.progress).toEqual({ done: 3, total: 3 })
})

it('stores nothing for a canvas that is deleted', async () => {
  await transaction(async () => actions.deleteCanvas(canvasId))
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  expect(await db.select().from(table).where(eq(table.canvasId, canvasId))).toEqual([])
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
