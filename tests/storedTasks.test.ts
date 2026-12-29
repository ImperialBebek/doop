import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import { roleName } from '../shared/agents.ts'
import { STORYBOOK_WORKER } from '../shared/storybookSource.ts'
import * as actions from '../server/canvas/actions.ts'
import { onCanvasEvent } from '../server/canvas/events.ts'
import { store } from '../server/canvas/store.ts'
import { db } from '../server/db/index.ts'
import * as persist from '../server/db/persist.ts'
import { tasks as table } from '../server/db/schema.ts'
import { transaction } from '../server/db/writes/journal.ts'
import * as customAgents from '../server/workspaces/customAgents.ts'
import { addQueuedCard, finishCard, retryCard } from './support/cards.ts'
import type { AgentTask } from '../shared/types.ts'
import { streamChunk } from './support/streamChunk.ts'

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

const doop = actions.resolveActor({ name: 'Doop', kind: 'agent' })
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
  const card = (await addQueuedCard(canvasId, 'A calmer hero', 'Ada', ['doop'], [], 'ada'))!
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

const runTransaction = db.transaction.bind(db)

/** Postgres takes the next transaction, but the connection is cut before it says so. */
function loseNextAnswer() {
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    await runTransaction(work)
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
    await streamChunk(frame.id, '<p>Hi</p>', claude('ada'), { start: true, done: true })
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

const queue = async (title: string, agents = ['doop']) =>
  (await addQueuedCard(canvasId, title, 'Ada', agents, [], 'ada'))!

it('queues a prompt once, and starts the card again when it failed', async () => {
  const [card, again] = [await queue('A calmer hero'), await queue('A calmer hero')]
  expect(again).toEqual(card)
  await actions.takeQueuedCardsFor(canvasId, 'Doop', 'ada')
  await actions.failCard(canvasId, card.id, 'No model')
  expect(await persist.readTask(canvasId, card.id)).toMatchObject({ agentName: 'Doop', failureReason: 'No model' })
  expect(await queue('A calmer hero')).toMatchObject({ id: card.id, agentName: '' })
  expect(await persist.readTasks(canvasId)).toMatchObject([{ id: card.id }])
  expect(await persist.readTask(canvasId, card.id)).not.toHaveProperty('failedAt')
  await finishCard(canvasId, card.id)
  expect((await queue('A calmer hero')).id).not.toBe(card.id)
})

it('hands a card to each agent of its pipeline in turn, and keeps the last answer', async () => {
  const { id } = await queue('A calmer hero', ['ux', 'copy'])
  const [ux, copy] = ['ux', 'copy'].map((role) => actions.resolveActor({ name: roleName(role), kind: 'agent' }))
  const answer = (text: string) => actions.recordWorkReply(canvasId, { cardIds: [id], feedbackIds: [] }, text, 'Test')
  expect(await actions.takeQueuedCardsFor(canvasId, copy!.name)).toEqual([])
  expect(await actions.takeQueuedCardsFor(canvasId, ux!.name)).toMatchObject([{ id, stage: 0 }])
  await answer('Drew it.')
  expect(await actions.advanceCard(canvasId, id, ux!)).toMatchObject({ stage: 1, agentName: '' })
  expect(await persist.readTask(canvasId, id)).not.toHaveProperty('claimedAt')
  await actions.takeQueuedCardsFor(canvasId, copy!.name)
  await answer('Worded it.')
  await actions.advanceCard(canvasId, id, copy!)
  expect(await persist.readTask(canvasId, id)).toMatchObject({ endedAt: expect.any(Number), reply: 'Worded it.' })
})

it('reads the team before a card is stored, so a read that fails leaves nothing half done', async () => {
  const unread = () => vi.spyOn(customAgents, 'rosterFor').mockRejectedValueOnce(new Error('no database'))
  const plan = await actions.planSubmission(canvasId, 'Ada', {
    title: 'A calmer hero',
    agents: ['ux', 'copy'],
    userId: 'ada',
  })
  if (plan?.action !== 'queue') throw new Error('the card is new')
  unread()
  await expect(actions.startSubmission(canvasId, 'Ada', plan)).rejects.toThrow('no database')
  expect(await persist.readTasks(canvasId)).toEqual([])

  await actions.startSubmission(canvasId, 'Ada', plan)
  unread()
  await expect(actions.advanceCard(canvasId, plan.card.id, doop)).rejects.toThrow('no database')
  expect(await persist.readTask(canvasId, plan.card.id)).toMatchObject({ stage: 0 })
})

it('leaves a stopped card stopped, until it is retried', async () => {
  const { id } = await queue('A calmer hero')
  await actions.takeQueuedCardsFor(canvasId, 'Doop')
  await actions.stopCard(canvasId, id, 'Ben')
  await actions.advanceCard(canvasId, id, doop)
  await actions.failCard(canvasId, id, 'Something else')
  expect(await actions.takeQueuedCardsFor(canvasId, 'Doop')).toEqual([])
  const stopped = (await persist.readTask(canvasId, id))!
  expect(stopped).toMatchObject({ failureReason: 'Stopped by Ben.' })
  expect(stopped).not.toHaveProperty('endedAt')
  await retryCard(canvasId, id, 'Ben')
  expect(await actions.takeQueuedCardsFor(canvasId, 'Doop')).toMatchObject([{ id }])
})

it('pauses the cards of an agent that went silent', async () => {
  const { id } = await queue('A calmer hero')
  await actions.takeQueuedCardsFor(canvasId, 'Doop')
  await actions.setAgentStatus(canvasId, doop, 'Drawing the hero')
  await actions.endAgentTasks(canvasId, doop, Date.now())
  const [status, card] = await persist.readTasks(canvasId)
  expect(status).toMatchObject({ status: 'Drawing the hero', endedAt: expect.any(Number) })
  expect(card).toMatchObject({ id, failureReason: expect.stringContaining('disconnected before finishing') })
  expect(card).not.toHaveProperty('endedAt')
})

it('gives a card to one of the claims made at once, and says once that it ended', async () => {
  const cards = [await queue('A calmer hero'), await queue('A bolder footer')]
  const claims = await Promise.all([1, 2, 3].map(() => actions.takeQueuedCardsFor(canvasId, 'Doop')))
  expect(new Set(claims.flat().map(({ id }) => id))).toEqual(new Set(cards.map(({ id }) => id)))
  expect(claims.flat()).toHaveLength(2)
  const ended: string[] = []
  const unsubscribe = onCanvasEvent((_canvasId, { type }) => void ended.push(type))
  const [hero, footer] = cards.map(({ id }) => id)
  await Promise.all([1, 2].map(() => actions.advanceCard(canvasId, hero!, doop)))
  await Promise.all([1, 2].map(() => actions.failCard(canvasId, footer!, 'No model')))
  expect(ended).toEqual(['task.completed', 'task.failed'])
  unsubscribe()
})

it('does each step of a run’s card once when the answer to it got lost', async () => {
  const { id } = await queue('A calmer hero', ['ux', 'copy'])
  const take = (role: string) => actions.takeQueuedCardsFor(canvasId, roleName(role))
  const ended: string[] = []
  const unsubscribe = onCanvasEvent((_canvasId, { type }) => void ended.push(type))
  loseNextAnswer()
  expect(await take('ux')).toMatchObject([{ id, agentName: roleName('ux') }])
  loseNextAnswer()
  expect(await actions.advanceCard(canvasId, id, doop)).toMatchObject({ stage: 1, agentName: '' })
  await take('copy')
  loseNextAnswer()
  await actions.failCard(canvasId, id, 'No model')
  await retryCard(canvasId, id, 'Ada')
  await take('copy')
  loseNextAnswer()
  expect(await actions.advanceCard(canvasId, id, doop)).toMatchObject({ endedAt: expect.any(Number) })
  expect(ended).toEqual(['task.failed', 'task.completed'])
  unsubscribe()
})

it('tells of what a person did to a card also when the answer to it got lost', async () => {
  const said: string[] = []
  const unsubscribe = onCanvasEvent((_canvasId, { type }) => void said.push(type))
  const input = { title: 'A calmer hero', userId: 'ada' }
  const send = async (what: actions.CardSubmission) => {
    const plan = await actions.planSubmission(canvasId, 'Ada', what)
    if (!plan || plan.action === 'existing') throw new Error('nothing to do')
    loseNextAnswer()
    return actions.startSubmission(canvasId, 'Ada', plan)
  }
  const { action, card } = (await send(input))!
  expect(action).toBe('queue')
  loseNextAnswer()
  expect(await actions.stopCard(canvasId, card.id, 'Ada')).toMatchObject({ failureReason: 'Stopped by Ada.' })
  expect(await send({ retry: card.id })).toMatchObject({ action: 'retry', card: { id: card.id } })
  loseNextAnswer()
  await finishCard(canvasId, card.id)
  expect(said).toEqual(['task.failed', 'task.completed'])
  expect(await persist.readTasks(canvasId)).toMatchObject([{ id: card.id, endedAt: expect.any(Number) }])
  unsubscribe()
})

it('keeps a claim whose answer got lost while Postgres went away', async () => {
  const { id } = await queue('A calmer hero')
  loseNextAnswer()
  vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
  expect(await actions.takeQueuedCardsFor(canvasId, 'Doop')).toMatchObject([{ id, agentName: 'Doop' }])
})

it('shows a card as it is when it was stopped before the lost answer to its claim was made good', async () => {
  const { id } = await queue('A calmer hero')
  loseNextAnswer()
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    await actions.stopCard(canvasId, id, 'Ada')
    return runTransaction(work)
  })
  const shown: AgentTask[] = []
  actions.wire(
    (_canvasId, message) => void (message.type === 'task' && shown.push(message.task)),
    () => {},
  )
  expect(await actions.takeQueuedCardsFor(canvasId, 'Doop')).toMatchObject([{ id, agentName: 'Doop' }])
  expect(shown).toHaveLength(2)
  for (const card of shown) expect(card).toMatchObject({ id, failureReason: 'Stopped by Ada.' })
})

it('answers that a card was not queued when Postgres refuses it', async () => {
  vi.spyOn(db, 'transaction').mockRejectedValueOnce(
    Object.assign(new Error('the database is read-only'), { severity: 'ERROR' }),
  )
  await expect(transaction(() => queue('A calmer hero'))).rejects.toThrow("Couldn't save that change")
  expect(await persist.readTasks(canvasId)).toEqual([])
  expect(told).toEqual([])
})

it('stores nothing for a canvas that is deleted', async () => {
  await transaction(async () => actions.deleteCanvas(canvasId))
  await actions.setAgentStatus(canvasId, claude('ada'), 'Drawing the header')
  expect(await db.select().from(table).where(eq(table.canvasId, canvasId))).toEqual([])
})

it('reads a task on its own canvas only', async () => {
  const card = (await addQueuedCard(canvasId, 'A calmer hero', 'Ada'))!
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
