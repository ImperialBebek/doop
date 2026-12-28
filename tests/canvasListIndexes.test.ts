import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { canvasIdsOpenToEdit, readCanvasesReaching, workspaceCanvasIds } from '../server/workspaces/accessReads.ts'

/**
 * The canvas lists find their rows through the `canvases` indexes on owner, workspace and link
 * access, never by reading every canvas: production ran these scans about once a second over the
 * whole table. Each list's own query is planned with sequential scans priced out, and must still
 * look its canvases up by an index condition.
 */

const logged = vi.hoisted(() => [] as { sql: string; params: unknown[] }[])

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  const logger = { logQuery: (sql: string, params: unknown[]) => void logged.push({ sql, params }) }
  return { db: drizzle(await migratedPglite(), { schema, logger }) }
})

const client = () => (db as unknown as { $client: PGlite }).$client

/** The plan of the last query `run` sent that reads `canvases`, with sequential scans priced out. */
async function planOf(run: () => Promise<unknown>): Promise<string> {
  logged.length = 0
  await run()
  const query = logged.filter((q) => /from "canvases"/.test(q.sql)).at(-1)
  if (!query) throw new Error('no query read the canvases table')
  await client().exec('set enable_seqscan = off')
  try {
    const { rows } = await client().query<{ 'QUERY PLAN': string }>(`explain ${query.sql}`, query.params)
    return rows.map((row) => row['QUERY PLAN']).join('\n')
  } finally {
    await client().exec('reset enable_seqscan')
  }
}

const person = (userId: string, workspaceIds: string[] = []) => ({
  userId,
  workspaces: new Map(workspaceIds.map((id) => [id, 'member' as const])),
  folders: new Map(),
  grants: new Map(),
})

beforeAll(async () => {
  await db.insert(t.workspaces).values({ id: 'studio', name: 'Studio', ownerId: 'bo', createdAt: 1, updatedAt: 1 })
  const canvas = (id: string, more: Partial<typeof t.canvases.$inferInsert> = {}) => ({
    id,
    name: id,
    createdAt: 1,
    updatedAt: 1,
    ...more,
  })
  await db
    .insert(t.canvases)
    .values([
      canvas('ann-own', { ownerId: 'ann', updatedAt: 3 }),
      canvas('invited', { ownerId: 'bo', updatedAt: 2 }),
      canvas('in-studio', { ownerId: 'bo', workspaceId: 'studio' }),
      canvas('bo-private', { ownerId: 'bo' }),
      canvas('edit-link', { ownerId: 'bo', linkAccess: 'edit' }),
      canvas('ownerless'),
    ])
  await db.insert(t.canvasMembers).values({ canvasId: 'invited', userId: 'ann', addedBy: 'bo', addedAt: 1 })
  /* the planner picks by the table's statistics: a few thousand other people's private canvases
     make it look like production, where a person's canvases are a sliver of the table */
  await client().exec(`
    insert into canvases (id, name, owner_id, created_at, updated_at)
      select 'other-' || n, 'Other', 'person-' || (n % 1000), 1, 1 from generate_series(1, 4000) n;
    analyze canvases`)
}, 30_000)

describe('the canvas lists', () => {
  it("list a person's own, invited and workspace canvases, newest change first", async () => {
    const listed = await readCanvasesReaching(person('ann', ['studio']))
    expect(listed.map((canvas) => canvas.access.id)).toEqual(['ann-own', 'invited', 'in-studio'])
    expect((await readCanvasesReaching(person('ann'))).map((canvas) => canvas.access.id)).toEqual([
      'ann-own',
      'invited',
    ])
  })

  it("find a person's canvases by the owner index, invited ones and all", async () => {
    const plan = await planOf(() => readCanvasesReaching(person('ann', ['studio'])))
    expect(plan).toMatch(/Index Cond: \(+owner_id = /)
    expect(plan).toMatch(/Index Cond: \(+workspace_id = /)
    expect(plan).not.toMatch(/Seq Scan on canvases/)
  })

  it('find the canvases an edit link or no owner opens by their indexes', async () => {
    expect((await canvasIdsOpenToEdit()).sort()).toEqual(['edit-link', 'ownerless'])
    const plan = await planOf(canvasIdsOpenToEdit)
    expect(plan).toMatch(/Index Cond: \(+link_access = /)
    expect(plan).toMatch(/Index Cond: \(+owner_id IS NULL/)
  })

  it("find a workspace's canvases by the workspace index", async () => {
    expect(await workspaceCanvasIds('studio')).toEqual(['in-studio'])
    expect(await planOf(() => workspaceCanvasIds('studio'))).toMatch(/Index Cond: \(+workspace_id = /)
  })
})
