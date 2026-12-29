import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, expect, it } from 'vitest'
import { migratedPglite } from './support/pgliteSnapshot.ts'

/** Migration 0094 gives a workspace's rows foreign keys. What an earlier deletion left behind would be refused by
 *  them, so the migration removes it, and nothing else. */

let client: PGlite

const KEYED = ['folders', 'user_groups', 'workspace_invites', 'workspace_members', 'fonts']
const SCOPED = ['custom_agents', 'agent_overrides', 'skills']

beforeAll(async () => {
  client = await migratedPglite()
  for (const table of KEYED)
    await client.exec(`alter table ${table} drop constraint ${table}_workspace_id_workspaces_id_fk`)
  for (const table of SCOPED) await client.exec(`alter table ${table} drop column workspace_id`)
  await client.exec(`alter table folder_grants drop constraint folder_grants_folder_id_folders_id_fk;
    alter table user_group_members drop constraint user_group_members_group_id_user_groups_id_fk;
    insert into workspaces (id, name, owner_id, created_at, updated_at) values ('kept', 'Kept', 'ada', 1, 1)`)
})

/** One row of everything a workspace, or (null) a person, has. */
async function fill(workspace: string | null) {
  const id = workspace ?? 'personal'
  const scope = workspace ? `ws:${workspace}` : 'user:ada'
  await client.exec(`
    insert into fonts (id, workspace_id, family, weight, style, format, asset_id, ext, file_name, size, uploaded_by, created_at)
      values ('${id}', ${workspace ? `'${workspace}'` : 'null'}, 'Sans', '400', 'normal', 'woff2', 'a', 'woff2', 'a', 1, 'ada', 1);
    insert into custom_agents (id, scope, handle, name, color, blurb, brief, created_by, created_at, updated_at)
      values ('${id}', '${scope}', 'brand', 'Brand', '#112233', 'b', 'b', 'ada', 1, 1);
    insert into agent_overrides (scope, role_id, updated_by, updated_at) values ('${scope}', 'critic', 'ada', 1);
    insert into skills (id, scope, handle, description, body, created_by, created_at, updated_at)
      values ('${id}', '${scope}', 'brand', 'd', 'b', 'ada', 1, 1)`)
  if (!workspace) return
  await client.exec(`
    insert into workspace_members (workspace_id, user_id, role, added_by, added_at) values ('${id}', 'ada', 'owner', 'ada', 1);
    insert into workspace_invites (id, workspace_id, email, role, invited_by, created_at)
      values ('${id}', '${id}', 'bo@test.dev', 'member', 'ada', 1);
    insert into folders (id, workspace_id, name, created_by, created_at, updated_at) values ('${id}', '${id}', 'F', 'ada', 1, 1);
    insert into folder_grants (folder_id, principal_type, principal_id, role, added_by, added_at)
      values ('${id}', 'user', 'bo', 'view', 'ada', 1);
    insert into user_groups (id, workspace_id, name, created_by, created_at, updated_at) values ('${id}', '${id}', 'G', 'ada', 1, 1);
    insert into user_group_members (group_id, user_id, added_by, added_at) values ('${id}', 'bo', 'ada', 1)`)
}

it('removes what is left of a workspace that is gone, and keeps the rest', async () => {
  for (const workspace of ['kept', 'gone', null]) await fill(workspace)
  const migration = new URL('../server/db/migrations/0094_workspace_foreign_keys.sql', import.meta.url)
  await client.transaction(async (tx) => {
    for (const statement of readFileSync(migration, 'utf8').split('--> statement-breakpoint')) await tx.exec(statement)
  })

  const left = async (table: string, column: string) => {
    const { rows } = await client.query<{ at: string | null }>(`select ${column} as at from ${table} order by 1`)
    return rows.map((row) => row.at)
  }
  for (const table of ['folders', 'user_groups', 'workspace_invites', 'workspace_members'])
    expect(await left(table, 'workspace_id'), table).toEqual(['kept'])
  expect(await left('folder_grants', 'folder_id')).toEqual(['kept'])
  expect(await left('user_group_members', 'group_id')).toEqual(['kept'])
  for (const table of ['fonts', ...SCOPED]) expect(await left(table, 'workspace_id'), table).toEqual(['kept', null])
})
