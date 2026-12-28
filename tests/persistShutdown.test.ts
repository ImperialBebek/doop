import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentTask, Canvas, TaskFeedback } from '../shared/types.ts'

/*
 * A database a network away: a commit lands only after its round trip, so at a shutdown the rows
 * of the last operations (a canvas, a task, feedback) are still on their way, and the database can
 * refuse one (`refusals`). It is an embedded one here, which says what landed.
 */
const network = vi.hoisted(() => ({ delay: 0, refusals: 0 }))

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  const database = await migratedPglite()
  const query = database.query.bind(database) as (...statement: unknown[]) => Promise<never>
  database.query = async (...statement: unknown[]) => {
    if (network.delay) await new Promise((resolve) => setTimeout(resolve, network.delay))
    if (network.refusals-- > 0)
      throw Object.assign(new Error('the database is read-only'), { severity: 'ERROR', code: '25006' })
    return query(...statement)
  }
  return { db: drizzle(database, { schema }) }
})

const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { storeRow, transaction, unattended } = await import('../server/db/writes/journal.ts')

const canvas = { id: 'canvas-1', name: 'Pins', frames: [], createdAt: 1, updatedAt: 1 } as unknown as Canvas
const task = { id: 'task-1', agentName: 'Ada', color: '#000', status: 'done', startedAt: 1 } as AgentTask
const feedback: TaskFeedback = {
  id: 'fb-1',
  taskId: 'task-1',
  canvasId: 'canvas-2',
  agentName: 'Ada',
  from: 'Grace',
  text: 'Nice',
  at: 1,
}

/** What is stored, by id. */
async function landed() {
  network.delay = 0
  const idsIn = async (table: typeof t.canvases | typeof t.tasks | typeof t.feedback) =>
    (await db.select({ id: table.id }).from(table)).map(({ id }) => id)
  return [...(await idsIn(t.canvases)), ...(await idsIn(t.tasks)), ...(await idsIn(t.feedback))]
}

beforeEach(async () => {
  Object.assign(network, { delay: 0, refusals: 0 })
  for (const table of [t.canvases, t.tasks, t.feedback]) await db.delete(table)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/* first: a module that has shut down gives such an operation one try */
it('gives an operation nobody waits for its next try at shutdown, instead of its wait', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  /* no wait ends by itself */
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  network.refusals = 1
  void unattended(async () => storeRow('canvas-1', (rows) => persist.saveTask(rows, 'canvas-1', task)))
  await vi.waitUntil(() => network.refusals < 1)
  expect(await landed()).toEqual([])

  await persist.flush(() => undefined)

  expect(await landed()).toEqual(['task-1'])
})

it('waits at shutdown for the commits still on their way, and counts them', async () => {
  network.delay = 100
  transaction(() => storeRow('canvas-1', (rows) => persist.saveCanvas(rows, canvas)))
  transaction(() => storeRow('canvas-1', (rows) => persist.saveTask(rows, 'canvas-1', task)))
  transaction(() => storeRow('canvas-2', (rows) => persist.saveFeedback(rows, feedback)))

  const waiting = await persist.flush(() => undefined)

  expect(await landed()).toEqual(['canvas-1', 'task-1', 'fb-1'])
  expect(waiting).toEqual({ frames: 0, versions: 0, components: 0, background: 0, awaited: 3 })
})
