import { expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { AgentTask } from '../shared/types.ts'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import type { RowBatch } from '../server/db/writes/rowBatch.ts'

/* An agent's answer must survive a restart, and saving it must never undo what the next write says. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const { storeRow, transaction } = await import('../server/db/writes/journal.ts')

const CANVAS = 'canvas-1'

/** An operation that changed this row: over once the row is stored. */
const save = (canvasId: string, put: (rows: RowBatch) => void) => transaction(async () => storeRow(canvasId, put))

it('keeps a card’s answer and its model across a reload', async () => {
  const card: AgentTask = {
    id: 'card-1',
    agentName: 'Doop',
    color: '#000',
    status: 'Make the hero calmer',
    startedAt: 1,
    queuedBy: 'Kevin',
    claimedAt: 2,
  }
  const answered = { ...card, reply: 'Softened the hero.', ranOn: 'Doop (claude-sonnet-5)', endedAt: 3 }
  await Promise.all([
    save(CANVAS, (rows) => persist.saveTask(rows, CANVAS, card)),
    save(CANVAS, (rows) => persist.saveTask(rows, CANVAS, answered)),
  ])
  const tasks = await persist.readTasks(CANVAS)
  expect(tasks.find((x) => x.id === card.id)).toMatchObject({
    reply: 'Softened the hero.',
    ranOn: 'Doop (claude-sonnet-5)',
    endedAt: 3,
  })
})

it('deleting a canvas waits for the commits on their way there, so no row comes back', async () => {
  const canvasId = 'canvas-gone'
  const card: AgentTask = {
    id: 'card-gone',
    agentName: 'Doop',
    color: '#000',
    status: 'Make it pop',
    startedAt: 1,
    queuedBy: 'Kevin',
  }
  /* a run's last writes, then the canvas is deleted in the same tick */
  void save(canvasId, (rows) => persist.saveTask(rows, canvasId, { ...card, reply: 'Popped.' }))
  void save(canvasId, (rows) => persist.saveTask(rows, canvasId, { ...card, reply: 'Popped.', endedAt: 3 }))
  persist.deleteCanvas(canvasId)
  await vi.waitFor(async () => {
    expect(await db.select().from(t.tasks).where(eq(t.tasks.canvasId, canvasId))).toEqual([])
  })
  /* and stays gone once every write has had its turn */
  await persist.settleWrites(() => undefined)
  expect(await db.select().from(t.tasks).where(eq(t.tasks.canvasId, canvasId))).toEqual([])
})

it('finds the canvases whose agent comment waits for an agent, without opening them', async () => {
  const row = { snippet: '', fromName: 'Kevin', text: '@Doop make it calmer', at: 1, forAgent: true }
  await db.insert(t.comments).values([
    { ...row, id: 'waiting', canvasId: 'canvas-waiting' },
    { ...row, id: 'taken', canvasId: 'canvas-taken', claimedBy: 'Doop' },
    { ...row, id: 'note', canvasId: 'canvas-note', forAgent: false },
  ])
  const ids = ['canvas-waiting', 'canvas-taken', 'canvas-note']
  expect([...(await persist.canvasesWithWaitingComments(ids))]).toEqual(['canvas-waiting'])
})
