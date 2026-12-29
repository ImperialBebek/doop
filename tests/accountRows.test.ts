import { expect, it } from 'vitest'
import { migratedPglite } from './support/pgliteSnapshot.ts'

/** Columns that hold an account's id and outlive it, each for its reason. */
const KEPT = {
  'actor_ticket_holders.user_id': 'read once the account is gone, to close its sockets',
  'assets.owner_id': 'designs of other people may show the upload',
  'canvas_members.user_id': 'purgeUserData takes them out, and tells the rooms',
  'canvases.owner_id': 'a shared canvas stays with the others',
  'fonts.owner_id': 'designs of other people may use the font',
  'user_group_members.user_id': 'leaving the workspace takes them out',
  'workspace_members.user_id': 'purgeUserData takes them out, and changes the seats',
  'workspaces.owner_id': 'the workspace stays with its members',
}

it('removes with an account every row that names it, or clears the name', async () => {
  const pg = await migratedPglite()
  const { rows } = await pg.query<{ column: string }>(`
    select table_name || '.' || column_name as column
    from information_schema.columns c
    where table_schema = 'public' and column_name in ('user_id', 'owner_id') and not exists (
      select 1 from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
      where k.contype = 'f' and k.confrelid = '"user"'::regclass and k.confdeltype in ('c', 'n')
        and k.conrelid = quote_ident(c.table_name)::regclass and a.attname = c.column_name
    )
    order by 1`)
  expect(rows.map(({ column }) => column)).toEqual(Object.keys(KEPT))
})
