import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../server/db/index.ts'
import { deleteCanvasRows } from '../server/db/persist.ts'
import { RowBatch } from '../server/db/writes/rowBatch.ts'

/** What the database keeps of a canvas that was deleted. */

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const client = () => (db as unknown as { $client: PGlite }).$client

/** Tables whose rows outlive the canvas they name, each for its reason. */
const KEPT = {
  actor_cleanups: 'the actor of the deleted canvas still has to be told',
  actor_content_outbox: 'nothing writes it any more',
  agent_feedback: 'read by the admins of the server',
  assets: 'other canvases may show the upload',
  automation_runs: 'the history of an automation, which goes with it',
  linear_sessions: "the account's, which answers in Linear",
  live_activities: 'the next delivery ends it on the phone, and drops it',
  safety_reports: 'read by the admins of the server',
  slack_sessions: "the account's, which answers in Slack",
  webhooks: "the account's, listed in its settings",
}

const CREDENTIALS = ['github_connections', 'sync_edges', 'sync_keys', 'sync_links']

const VALUES: Record<string, string> = {
  bigint: '1',
  boolean: 'false',
  'double precision': '1',
  integer: '1',
  jsonb: `'{}'`,
}

/** A row in each of these tables, every column that must have a value holding the id. */
async function addRows(tables: string[], id: string) {
  const { rows } = await client().query<{ table: string; column: string; type: string }>(
    `select table_name as table, column_name as column, data_type as type from information_schema.columns
     where table_schema = 'public' and table_name = any($1)
       and (column_name = 'canvas_id' or (is_nullable = 'NO' and column_default is null))`,
    [tables],
  )
  await client().transaction(async (tx) => {
    /* the accounts and frames they name do not have to be there */
    await tx.exec(`set local session_replication_role = replica`)
    for (const table of tables) {
      const columns = rows.filter((row) => row.table === table)
      const values = columns.map(({ type }) => VALUES[type] ?? `'${id}'`)
      await tx.exec(
        `insert into "${table}" (${columns.map(({ column }) => `"${column}"`).join()}) values (${values.join()})`,
      )
    }
  })
}

async function tablesNaming(column: string): Promise<string[]> {
  const { rows } = await client().query<{ table: string }>(
    `select table_name as table from information_schema.columns
     where table_schema = 'public' and column_name = $1 order by 1`,
    [column],
  )
  return rows.map(({ table }) => table)
}

/** Those of the tables that have a row with the id. */
async function holding(tables: string[], id: string): Promise<string[]> {
  const held = await Promise.all(
    tables.map((table) => client().query(`select 1 from "${table}" as r where to_jsonb(r)::text like '%"${id}"%'`)),
  )
  return tables.filter((_, i) => held[i]!.rows.length)
}

async function deleteCanvas(id: string) {
  const rows = new RowBatch()
  deleteCanvasRows(rows, id)
  await rows.store()
}

beforeEach(() => client().exec('truncate canvases cascade'))

it('deletes with a canvas every row that names it, but for those kept', async () => {
  const tables = await tablesNaming('canvas_id')
  await addRows(['canvases', ...tables], 'gone')
  expect(await holding(tables, 'gone')).toEqual(tables)

  await deleteCanvas('gone')
  expect(await holding(['canvases', ...tables], 'gone')).toEqual(Object.keys(KEPT))
})

it('takes the GitHub connections, the sync keys and what they recorded, of that canvas alone', async () => {
  for (const id of ['gone', 'other']) await addRows(['canvases', ...CREDENTIALS], id)
  await deleteCanvas('gone')
  expect(await holding(CREDENTIALS, 'gone')).toEqual([])
  expect(await holding(CREDENTIALS, 'other')).toEqual(CREDENTIALS)
})

it('takes what canvases deleted before the keys were there left behind (migration 0099)', async () => {
  await client().exec(`
    alter table github_connections drop constraint github_connections_canvas_id_canvases_id_fk;
    alter table sync_edges drop constraint sync_edges_key_id_sync_keys_id_fk;
    alter table sync_links drop constraint sync_links_key_id_sync_keys_id_fk;
    alter table sync_keys drop constraint sync_keys_canvas_id_canvases_id_fk`)
  await addRows(CREDENTIALS, 'gone')
  await addRows(['canvases', ...CREDENTIALS], 'other')

  const migration = new URL('../server/db/migrations/0099_canvas_credentials_foreign_keys.sql', import.meta.url)
  await client().transaction(async (tx) => {
    for (const statement of readFileSync(migration, 'utf8').split('--> statement-breakpoint')) await tx.exec(statement)
  })
  expect(await holding(CREDENTIALS, 'gone')).toEqual([])
  expect(await holding(CREDENTIALS, 'other')).toEqual(CREDENTIALS)
  await expect(addKey('gone')).rejects.toThrow()
})

const addKey = (canvasId: string) =>
  client().exec(
    `insert into sync_keys (id, secret, canvas_id, name, created_by, created_at)
     values ('late', 'dk_late', '${canvasId}', 'App', 'ada', 1)`,
  )
