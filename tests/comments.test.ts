import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import { onCanvasEvent } from '../server/canvas/events.ts'
import { store } from '../server/canvas/store.ts'
import { db } from '../server/db/index.ts'
import * as persist from '../server/db/persist.ts'
import { comments } from '../server/db/schema.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import { DEFAULT_ROLE_NAME } from '../shared/agents.ts'
import { canvasPages } from '../shared/pages.ts'
import type { ServerMessage } from '../shared/types.ts'

/* Comments against an embedded Postgres: what each change does to the rows, and what the room hears of it. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/canvas/distill.ts', () => ({ onDecision: () => {} }))

const room: ServerMessage[] = []
const heard = () => room.flatMap((message) => (message.type === 'comment' ? [message.comment] : []))
let canvasId: string
let pageId: string

beforeEach(async () => {
  actions.wire(
    (id, message) => id === canvasId && room.push(message),
    () => {},
  )
  const canvas = await transaction(async () => store.createCanvas('Comments'))
  canvasId = canvas.id
  pageId = canvasPages(canvas)[0]!.id
  room.length = 0
})
afterEach(() => {
  vi.restoreAllMocks()
})

async function post(text = 'Move it closer') {
  const at = { pageId, x: 10, y: 20 }
  return (await transaction(() => actions.addCanvasComment(canvasId, { ...at, text }, 'Ada', 'ada')))!
}
const reply = (to: string, text = 'Agreed') => actions.replyToComment(to, text, 'Bo', 'bo')
const claim = () => actions.takeAgentCommentsFor(canvasId, DEFAULT_ROLE_NAME)
const read = (id: string) => persist.readComment(id)

it('puts a reply after everything in its thread, also when the clock stands still', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_000)
  const root = await post()
  const [first, second] = [(await reply(root.id, 'one'))!, (await reply(root.id, 'two'))!]
  expect([root.at, first.at, second.at]).toEqual([1_000, 1_001, 1_002])
  /* a reply to a reply is in the same thread */
  expect(await reply(second.id, 'three')).toMatchObject({ parentId: root.id, pageId, x: 10, y: 20 })
  expect((await persist.readThread(first)).map(({ text }) => text)).toEqual(['Move it closer', 'one', 'two', 'three'])
  expect((await persist.readComments(canvasId)).map(({ text }) => text)[0]).toBe('three')
})

it('closes a thread with its open replies, takes none after that, and keeps its request as one decision', async () => {
  const events: string[] = []
  const stop = onCanvasEvent((_id, event) => void events.push(event.type))
  const root = await post('@doop make it round')
  const [early, late] = [(await reply(root.id))!, (await reply(root.id))!]
  await actions.resolveComment(early.id, 'Bo')
  expect((await read(root.id))?.resolvedAt).toBeUndefined()
  const resolved = await Promise.all([actions.resolveComment(root.id, 'Ada'), actions.resolveComment(root.id, 'Cy')])
  expect(resolved.map((comment) => comment?.resolvedBy)).toEqual(['Ada', 'Ada'])
  expect((await read(early.id))?.resolvedBy).toBe('Bo')
  expect((await read(late.id))?.resolvedBy).toBe('Ada')
  expect(await reply(root.id)).toBeUndefined()
  expect(await persist.insertComment({ ...late, id: 'too-late' })).toEqual([])
  expect((await persist.readDecisions(canvasId)).map(({ text }) => text)).toEqual(['@doop make it round'])
  expect(events.filter((type) => type === 'comment.resolved')).toHaveLength(2)
  stop()
})

it('gives a request to one run only, and to none once it is failed, handed back or resolved', async () => {
  const { id } = await post('@doop make it round')
  expect(await actions.pendingWorkAgents(canvasId)).toEqual([DEFAULT_ROLE_NAME])
  const taken = await Promise.all([claim(), claim()])
  expect(taken.flat().map((comment) => comment.id)).toEqual([id])
  expect(await actions.retryComment(id, 'Ada')).toMatchObject({ claimedBy: DEFAULT_ROLE_NAME })

  await actions.failComment(id, 'No model')
  expect(await claim()).toEqual([])
  const retried = await actions.retryComment(id, 'Ada')
  expect(retried?.claimedBy ?? retried?.claimedAt ?? retried?.failedAt ?? retried?.failureReason).toBeUndefined()
  expect(await claim()).toHaveLength(1)

  const back = await actions.handBackComment(id, DEFAULT_ROLE_NAME)
  expect(back?.claimedBy ?? back?.forAgent ?? back?.targetAgent).toBeUndefined()
  expect(await actions.pendingWorkAgents(canvasId)).toEqual([])
  await actions.resolveComment(id, 'Ada')
  expect(await actions.failComment(id, 'Late')).toBeUndefined()
  expect(await actions.retryComment(id, 'Ada')).toBeUndefined()
  expect(await read(id)).toEqual(heard().at(-1))
})

it('rewords a comment only as its author saw it', async () => {
  const root = await post()
  const edited = await actions.editComment(root, 'Move it further', undefined, [])
  if (typeof edited === 'string') throw new Error(edited)
  expect(edited.editedAt).toBeGreaterThan(root.at)
  /* another tab, still with the first wording */
  expect(await actions.editComment(root, 'Remove it', undefined, [])).toBe('conflict')
  expect(await actions.editComment(edited, 'Remove it', undefined, [])).toBe('conflict')
  expect(await actions.editComment(edited, '@doop remove it', edited.editedAt, [])).toBe('mentions_changed')
  await actions.resolveComment(root.id, 'Bo')
  expect(await actions.editComment(edited, 'Remove it', edited.editedAt, [])).toBe('conflict')
  expect((await read(root.id))?.text).toBe('Move it further')
})

it('moves a thread as a whole, off the element it was on', async () => {
  const on = { frameId: 'f1', elementId: 'abc123', elementOrigin: { x: 1, y: 2 }, selector: 'body > p', snippet: '<p>' }
  const said = { canvasId, fromName: 'Ada', text: 'Bigger', at: 1, ...on }
  await db.insert(comments).values([
    { ...said, id: 'root' },
    { ...said, id: 'under', parentId: 'root', at: 2 },
  ])
  const moved = await transaction(() => actions.moveComment('under', { pageId, x: 5, y: 6 }, 'Bo'))
  expect(moved).toEqual({ id: 'root', canvasId, snippet: '', pageId, x: 5, y: 6, from: 'Ada', text: 'Bigger', at: 1 })
  expect(await read('under')).toEqual({ ...moved, id: 'under', parentId: 'root', at: 2 })
  expect((await db.select().from(comments)).filter(({ selector }) => selector)).toEqual([])
  expect(heard()).toHaveLength(2)
})

it('stores nothing on a canvas that was deleted meanwhile', async () => {
  const root = await post()
  await actions.deleteCanvas(canvasId)
  expect(await persist.insertComment({ ...root, id: 'too-late' })).toEqual([])
  expect(await persist.readComments(canvasId)).toEqual([])
})

it('puts a reply where its thread is once it is stored, though it was moved after the reply was begun', async () => {
  const root = await post()
  const insert = persist.insertComment
  vi.spyOn(persist, 'insertComment').mockImplementationOnce(async (comment) => {
    await persist.moveThread(root, { frameId: 'f1', elementId: 'abc123', snippet: '<p>' })
    return insert(comment)
  })
  const late = await reply(root.id)
  expect(late).toMatchObject({ parentId: root.id, frameId: 'f1', elementId: 'abc123', snippet: '<p>' })
  expect(late).not.toHaveProperty('pageId')
  expect(await read(late!.id)).toEqual(late)
})

it('tells nobody of a change that Postgres did not take', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const root = await post()
  room.length = 0
  const resolving = () => transaction(() => actions.resolveComment(root.id, 'Ada'))
  vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('database unavailable'))
  await expect(resolving()).rejects.toThrow(NotSaved)
  expect((await read(root.id))?.resolvedAt).toBeUndefined()
  expect(room).toEqual([])
  await resolving()
  expect(heard()).toMatchObject([{ id: root.id, resolvedBy: 'Ada' }])
})
