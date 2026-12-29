import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { asc } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { insertCanvas, writeCanvasAccess } from '../server/db/persist.ts'
import type { Canvas } from '../shared/types.ts'

/** A canvas is never in a workspace or folder that is gone: its row's foreign keys refuse it. */

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const client = () => (db as unknown as { $client: PGlite }).$client

const canvas = (id: string, workspaceId?: string, folderId?: string) =>
  ({ id, name: id, ownerId: 'ada', workspaceId, folderId, frames: [], createdAt: 1, updatedAt: 1 }) as unknown as Canvas

/** Every canvas, as `id: workspace/folder`. */
async function filed() {
  const rows = await db.select().from(t.canvases).orderBy(asc(t.canvases.id))
  return rows.map((row) => `${row.id}: ${row.workspaceId ?? '-'}/${row.folderId ?? '-'}`)
}

beforeEach(async () => {
  await db.delete(t.canvases)
  await db.delete(t.workspaces)
  await db.insert(t.workspaces).values({ id: 'team', name: 'Team', ownerId: 'ada', createdAt: 1, updatedAt: 1 })
  await db
    .insert(t.folders)
    .values({ id: 'folder', workspaceId: 'team', name: 'F', createdBy: 'ada', createdAt: 1, updatedAt: 1 })
})

it('refuses a new canvas in a workspace or folder that is gone', async () => {
  await insertCanvas(canvas('filed', 'team', 'folder'))
  await expect(insertCanvas(canvas('late', 'gone'))).rejects.toThrow()
  await expect(insertCanvas(canvas('later', 'team', 'gone'))).rejects.toThrow()
  expect(await filed()).toEqual(['filed: team/folder'])
})

it('refuses to move a canvas to one, and leaves it where it was', async () => {
  await insertCanvas(canvas('filed', 'team', 'folder'))
  await expect(writeCanvasAccess('filed', { workspaceId: 'gone', folderId: null })).rejects.toThrow()
  await expect(writeCanvasAccess('filed', { folderId: 'gone' })).rejects.toThrow()
  expect(await filed()).toEqual(['filed: team/folder'])
})

it('keeps the canvases of a workspace that is deleted', async () => {
  await insertCanvas(canvas('filed', 'team', 'folder'))
  await db.delete(t.workspaces)
  expect(await filed()).toEqual(['filed: -/-'])
})

it('takes canvases out of what was deleted before the keys were there (migration 0097)', async () => {
  await client().exec(`
    alter table canvases drop constraint canvases_workspace_id_workspaces_id_fk;
    alter table canvases drop constraint canvases_folder_id_folders_id_fk;
    drop index canvases_folder_idx`)
  for (const row of [
    canvas('filed', 'team', 'folder'),
    canvas('folder-gone', 'team', 'gone'),
    canvas('personal'),
    canvas('workspace-gone', 'gone', 'gone'),
  ])
    await insertCanvas(row)

  const migration = new URL('../server/db/migrations/0097_canvas_workspace_foreign_keys.sql', import.meta.url)
  await client().transaction(async (tx) => {
    for (const statement of readFileSync(migration, 'utf8').split('--> statement-breakpoint')) await tx.exec(statement)
  })
  expect(await filed()).toEqual(['filed: team/folder', 'folder-gone: team/-', 'personal: -/-', 'workspace-gone: -/-'])
})
