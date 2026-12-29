import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import { db } from '../server/db/index.ts'
import * as persist from '../server/db/persist.ts'
import { feedback as table } from '../server/db/schema.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import { DEFAULT_ROLE_NAME } from '../shared/agents.ts'
import type { ServerMessage } from '../shared/types.ts'
import { addQueuedCard } from './support/cards.ts'

/* Feedback on agent tasks against an embedded Postgres: what each change does to the row, and what the room hears. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/canvas/distill.ts', () => ({ onDecision: () => {} }))

const room: ServerMessage[] = []
const heard = () => room.flatMap((message) => (message.type === 'feedback' ? [message.feedback] : []))
const runner = { provider: 'chatgpt', model: 'gpt-6.2', effort: 'high' } as const
let canvasId: string

beforeEach(async () => {
  actions.wire(
    (id, message) => id === canvasId && room.push(message),
    () => {},
  )
  canvasId = (await transaction(async () => store.createCanvas('Feedback'))).id
  room.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const addCard = () => addQueuedCard(canvasId, 'A calmer hero', 'Ada', ['doop'], [], 'ada', undefined, runner)
const say = async (taskId: string, text = 'Darker') =>
  (await actions.addTaskFeedback(canvasId, taskId, 'Ada', text, 'ada'))!
const claim = () => actions.takeResidentFeedbackFor(canvasId, DEFAULT_ROLE_NAME)
const read = (id: string) => persist.readFeedbackEntry(id)

it('gives feedback to one run only, and again once it failed and a person retried it', async () => {
  const { id } = await say((await addCard())!.id)
  expect(await read(id)).toMatchObject({ from: 'Ada', fromUserId: 'ada', text: 'Darker', runner })
  const taken = await Promise.all([claim(), claim()])
  expect(taken.flat()).toMatchObject([{ id, claimedBy: DEFAULT_ROLE_NAME, claimedByResident: true }])
  /* nothing to retry while a run is on it */
  expect(await actions.retryTaskFeedback(id, 'Ada')).toMatchObject({ claimedBy: DEFAULT_ROLE_NAME })

  await actions.failTaskFeedback(id, 'No model')
  expect(await claim()).toEqual([])
  const retried = await actions.retryTaskFeedback(id, 'Ada')
  expect(retried?.claimedBy ?? retried?.deliveredAt ?? retried?.failedAt ?? retried?.failureReason).toBeUndefined()
  expect(await claim()).toHaveLength(1)
  expect(await read(id)).toEqual(heard().at(-1))
})

it('keeps the answer of the run, and the feedback as a decision', async () => {
  const card = (await addCard())!
  const { id } = await say(card.id)
  await claim()
  await actions.failTaskFeedback(id, 'It crashed')
  await actions.recordWorkReply(canvasId, { cardIds: [card.id], feedbackIds: [id] }, ' Darker now. ', 'Doop')
  const done = await actions.completeTaskFeedback(id)
  expect(done).toMatchObject({ reply: 'Darker now.', ranOn: 'Doop', completedAt: expect.any(Number) })
  expect(done?.failedAt ?? done?.failureReason).toBeUndefined()
  expect(await persist.readFeedback(canvasId)).toEqual([done])
  expect(await persist.readTask(canvasId, card.id)).toMatchObject({ reply: 'Darker now.' })
  expect(await persist.readDecisions(canvasId)).toMatchObject([{ text: 'Darker', source: 'feedback', from: 'Ada' }])
})

it('asks the outside agent whose work it is about first, unless the server started since', async () => {
  const agent = (name: string) => ({ ...actions.resolveActor({ name, kind: 'agent' }), agentKey: `mcp:${name}` })
  const [ben, cy] = [agent('Ben'), agent('Cy')]
  await actions.setAgentStatus(canvasId, ben, 'Building the footer')
  const [task] = await persist.readTasks(canvasId)
  const { id } = await say(task!.id)
  expect(await actions.pendingWorkAgents(canvasId)).toEqual([])
  expect(await actions.openFeedbackFor(canvasId, cy)).toEqual([])
  expect(await actions.openFeedbackFor(canvasId, ben)).toMatchObject([{ id, agentKey: 'mcp:Ben' }])

  await db.update(table).set({ at: 1 })
  vi.useFakeTimers({ toFake: ['Date'], now: 2 })
  expect(await actions.pendingWorkAgents(canvasId)).toEqual([DEFAULT_ROLE_NAME])
  expect(await actions.takeFeedbackFor(canvasId, cy)).toMatchObject([{ id, claimedBy: 'Cy', claimedByResident: false }])
})

it('stores nothing on a canvas that was deleted meanwhile', async () => {
  const said = await say((await addCard())!.id)
  await actions.deleteCanvas(canvasId)
  expect(await persist.insertFeedback({ ...said, id: 'too-late' })).toEqual([])
  expect(await persist.readFeedback(canvasId)).toEqual([])
})

it('tells nobody of a claim that Postgres did not take', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await say((await addCard())!.id)
  room.length = 0
  vi.spyOn(persist, 'changeFeedback').mockRejectedValueOnce(new Error('database unavailable'))
  await expect(transaction(claim)).rejects.toThrow(NotSaved)
  expect(room).toEqual([])
  expect(await claim()).toHaveLength(1)
  expect(heard()).toHaveLength(1)
})
