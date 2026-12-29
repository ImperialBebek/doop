import { expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import type { RowBatch } from '../server/db/writes/rowBatch.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const { storeRow, transaction } = await import('../server/db/writes/journal.ts')

/** An operation that changed this row: over once the row is stored. */
const save = (canvasId: string, put: (rows: RowBatch) => void) => transaction(async () => storeRow(canvasId, put))

it('deleting a canvas waits for the commits on their way there, so no row comes back', async () => {
  const canvasId = 'canvas-gone'
  const line = {
    id: 'line-gone',
    actorName: 'Doop',
    actorKind: 'agent' as const,
    actorColor: '#000',
    message: 'popped',
    at: 1,
  }
  /* a run's last writes, then the canvas is deleted in the same tick */
  void save(canvasId, (rows) => persist.saveActivity(rows, canvasId, line))
  void save(canvasId, (rows) => persist.saveActivity(rows, canvasId, { ...line, id: 'line-too' }))
  persist.deleteCanvas(canvasId)
  await vi.waitFor(async () => {
    expect(await db.select().from(t.activity).where(eq(t.activity.canvasId, canvasId))).toEqual([])
  })
  /* and stays gone once every write has had its turn */
  await persist.settleWrites(() => undefined)
  expect(await db.select().from(t.activity).where(eq(t.activity.canvasId, canvasId))).toEqual([])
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
