import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, sharedServer, type Server } from './harness.ts'

/**
 * Folders and user groups live in Postgres alone (server/workspaces/folders.ts): what a change answers is
 * stored by then, one Postgres refuses changes nothing, and a list is read from the rows.
 */

let server: Server
let owner: Client
let ownerId: string
let memberId: string
let agentKey: string
let workspaceId: string

const ws = (path = '') => `/api/workspaces/${workspaceId}${path}`

beforeAll(async () => {
  server = await sharedServer()
  owner = new Client(server)
  const member = new Client(server)
  await owner.signUp('folder-writes-owner@test.dev', 'Owner')
  await member.signUp('folder-writes-member@test.dev', 'Member')
  ownerId = (await (await owner.get('/api/me')).json()).id
  memberId = (await (await member.get('/api/me')).json()).id
  workspaceId = (await (await owner.post('/api/workspaces', { name: 'Folder writes' })).json()).id
  await owner.post(ws('/members'), { email: 'folder-writes-member@test.dev' })
  agentKey = (await (await owner.post('/api/agent-keys', { name: 'folder-writes-agent' })).json()).secret
}, 70_000)

afterAll(() => server?.stop())

/** One stateless MCP tools/call with the owner's agent key. */
async function mcpCall(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${agentKey}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = (await res.json()) as { result: { isError?: boolean; content: { text?: string }[] } }
  return { isError: !!body.result.isError, text: body.result.content.map((block) => block.text ?? '').join('\n') }
}

async function makeFolder(name: string, parentId: string | null = null): Promise<string> {
  const res = await owner.post(ws('/folders'), { name, parentId })
  expect(res.status).toBe(200)
  return (await res.json()).id as string
}

async function makeGroup(name: string): Promise<string> {
  const res = await owner.post(ws('/groups'), { name })
  expect(res.status).toBe(200)
  return (await res.json()).id as string
}

const folderRow = async (id: string) =>
  (await server.sql(`select name, access, parent_id from folders where id = '${id}'`))[0]
const groupRow = async (id: string) => (await server.sql(`select name from user_groups where id = '${id}'`))[0]
const grantRows = (id: string) =>
  server.sql(`select principal_type, principal_id, role from folder_grants where folder_id = '${id}'`)
const memberRows = (id: string) => server.sql(`select user_id from user_group_members where group_id = '${id}'`)

/** Runs `work` while Postgres refuses every row of `table` that is written against `check`. */
async function refusing<T>(table: 'folders' | 'user_groups', check: string, work: () => Promise<T>): Promise<T> {
  await server.sql(`alter table ${table} add constraint refuse_folder_writes check (${check}) not valid`)
  try {
    return await work()
  } finally {
    await server.sql(`alter table ${table} drop constraint refuse_folder_writes`)
  }
}

describe('a change is in Postgres when it is answered', () => {
  it('a folder: made, renamed, opened and closed, deleted', async () => {
    const parent = await makeFolder('Campaigns')
    const id = await makeFolder('Spring', parent)
    expect(await folderRow(id)).toEqual({ name: 'Spring', access: null, parent_id: parent })

    expect((await owner.patch(ws(`/folders/${id}`), { name: 'Autumn' })).status).toBe(200)
    expect(await folderRow(id)).toMatchObject({ name: 'Autumn' })
    const byAgent = await mcpCall('update_folder', { folder_id: id, name: 'Winter' })
    expect(byAgent.isError, byAgent.text).toBe(false)
    expect(await folderRow(id)).toMatchObject({ name: 'Winter' })

    expect((await owner.patch(ws(`/folders/${parent}`), { access: 'none', name: 'Secret' })).status).toBe(200)
    expect(await folderRow(parent)).toMatchObject({ name: 'Secret', access: 'none' })

    expect((await owner.delete(ws(`/folders/${id}`))).status).toBe(200)
    expect(await folderRow(id)).toBeUndefined()
  })

  it('a grant: given, changed, taken back', async () => {
    const id = await makeFolder('Shared')
    const share = async (role: string | null) =>
      (await owner.put(ws(`/folders/${id}/grants`), { principalType: 'user', principalId: memberId, role })).status
    expect(await share('view')).toBe(200)
    expect(await grantRows(id)).toEqual([{ principal_type: 'user', principal_id: memberId, role: 'view' }])
    expect(await share('approve')).toBe(200)
    expect(await grantRows(id)).toEqual([{ principal_type: 'user', principal_id: memberId, role: 'approve' }])
    expect(await share(null)).toBe(200)
    expect(await grantRows(id)).toEqual([])
  })

  it('a group: made, renamed, joined and left, deleted with what it was granted', async () => {
    const id = await makeGroup('Writers')
    expect(await groupRow(id)).toEqual({ name: 'Writers' })
    expect((await owner.patch(ws(`/groups/${id}`), { name: 'Editors' })).status).toBe(200)
    expect(await groupRow(id)).toEqual({ name: 'Editors' })

    const joined = await owner.put(ws(`/groups/${id}/members/${memberId}`), {})
    expect((await joined.json()).memberIds).toEqual([memberId])
    await owner.put(ws(`/groups/${id}/members/${ownerId}`), {})
    expect(await memberRows(id)).toHaveLength(2)
    const left = await owner.delete(ws(`/groups/${id}/members/${memberId}`))
    expect((await left.json()).memberIds).toEqual([ownerId])
    expect(await memberRows(id)).toEqual([{ user_id: ownerId }])
    expect((await owner.delete(ws(`/groups/${id}/members/${memberId}`))).status).toBe(404)

    const folder = await makeFolder('For the editors')
    await owner.put(ws(`/folders/${folder}/grants`), { principalType: 'group', principalId: id, role: 'edit' })
    expect(await grantRows(folder)).toHaveLength(1)
    expect((await owner.delete(ws(`/groups/${id}`))).status).toBe(200)
    expect(await groupRow(id)).toBeUndefined()
    expect(await memberRows(id)).toEqual([])
    expect(await grantRows(folder)).toEqual([])
  })
})

describe('a change Postgres refuses', () => {
  it('a folder keeps its name, for a person and for an agent', async () => {
    const id = await makeFolder('Steady')
    const [byPerson, byAgent] = await refusing('folders', `id <> '${id}'`, async () => [
      await owner.patch(ws(`/folders/${id}`), { name: 'Changed' }),
      await mcpCall('update_folder', { folder_id: id, name: 'Changed' }),
    ])
    expect(byPerson.status).toBe(503)
    expect(await byPerson.json()).toEqual({ error: "Couldn't save that change. Try again.", code: 'not_saved' })
    expect(byAgent).toEqual({ isError: true, text: "Couldn't save that change. Try again." })
    expect(await folderRow(id)).toMatchObject({ name: 'Steady' })
    expect((await (await owner.get(ws(`/folders/${id}`))).json()).name).toBe('Steady')
  })

  it('a folder keeps its name and who sees it when both were to change', async () => {
    const id = await makeFolder('Open')
    /* only the name is refused: who sees it would have been stored on its own */
    const res = await refusing('folders', `id <> '${id}' or name <> 'Closed'`, () =>
      owner.patch(ws(`/folders/${id}`), { name: 'Closed', access: 'none' }),
    )
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'could not change who sees this folder' })
    expect(await folderRow(id)).toMatchObject({ name: 'Open', access: null })
    expect(await (await owner.get(ws(`/folders/${id}`))).json()).toMatchObject({ name: 'Open', access: 'edit' })
  })

  it('a folder is not made', async () => {
    const [byPerson, byAgent] = await refusing('folders', `name <> 'Never made'`, async () => [
      await owner.post(ws('/folders'), { name: 'Never made' }),
      await mcpCall('create_folder', { workspace_id: workspaceId, name: 'Never made' }),
    ])
    expect(byPerson.status).toBe(503)
    expect(await byPerson.json()).toMatchObject({ code: 'access_not_saved' })
    expect(byAgent.isError).toBe(true)
    const { folders } = (await (await owner.get(ws('/folders'))).json()) as { folders: { name: string }[] }
    expect(folders.map((folder) => folder.name)).not.toContain('Never made')
  })

  it('a group keeps its name', async () => {
    const id = await makeGroup('Constant')
    const res = await refusing('user_groups', `id <> '${id}'`, () =>
      owner.patch(ws(`/groups/${id}`), { name: 'Changed' }),
    )
    expect(res.status).toBe(503)
    expect(await groupRow(id)).toEqual({ name: 'Constant' })
    expect(await listedGroups()).toContainEqual(expect.objectContaining({ id, name: 'Constant' }))
  })
})

async function listedGroups() {
  return (await (await owner.get(ws('/groups'))).json()).groups as { id: string; name: string; memberIds: string[] }[]
}

it('the next request sees folders and a group changed in the database', async () => {
  const ids = [await makeFolder('By hand 1'), await makeFolder('By hand 2')]
  for (const folderId of ids) await owner.post('/api/canvases', { name: 'Filed', folderId })
  const group = await makeGroup('Hands')
  await owner.put(ws(`/groups/${group}/members/${ownerId}`), {})
  await server.sql(`update folders set name = 'Changed ' || name where id in ('${ids.join(`', '`)}')`)
  await server.sql(
    `insert into user_group_members (group_id, user_id, added_by, added_at) values ('${group}', '${memberId}', '${ownerId}', 1)`,
  )
  const names = ['Changed By hand 1', 'Changed By hand 2']
  expect((await (await owner.get(ws(`/folders/${ids[0]}`))).json()).name).toBe(names[0])
  const { folders } = (await (await owner.get(ws('/folders'))).json()) as { folders: { id: string; name: string }[] }
  expect(folders.filter((folder) => ids.includes(folder.id)).map((folder) => folder.name)).toEqual(names)
  /* the members in the order they were added */
  expect((await listedGroups()).find((listed) => listed.id === group)?.memberIds).toEqual([memberId, ownerId])
  const canvases = JSON.parse((await mcpCall('list_canvases', {})).text) as {
    folder_id?: string
    folder_name?: string
  }[]
  expect(ids.map((id) => canvases.find((canvas) => canvas.folder_id === id)?.folder_name)).toEqual(names)
})

it('answers with the group as it is, when another admin changed it at the same moment', async () => {
  const id = await makeGroup('Shifting')
  await owner.put(ws(`/groups/${id}/members/${memberId}`), {})
  /* the other admin's change lands between the request's read of the group and its write */
  const meanwhile = async (event: string, change: string, work: () => Promise<Response>) => {
    await server.sql(
      `create function meanwhile() returns trigger language plpgsql as $$ begin ${change}; return new; end $$`,
    )
    await server.sql(`create trigger meanwhile after ${event} for each row execute function meanwhile()`)
    try {
      return (await (await work()).json()) as { name: string; memberIds: string[] }
    } finally {
      await server.sql('drop function meanwhile cascade')
    }
  }
  const renamed = await meanwhile(
    'update on user_groups',
    `delete from user_group_members where group_id = '${id}'`,
    () => owner.patch(ws(`/groups/${id}`), { name: 'Shifted' }),
  )
  expect(renamed).toMatchObject({ name: 'Shifted', memberIds: [] })
  const joined = await meanwhile(
    'insert on user_group_members',
    `update user_groups set name = 'Shifted again' where id = '${id}'`,
    () => owner.put(ws(`/groups/${id}/members/${memberId}`), {}),
  )
  expect(joined).toMatchObject({ name: 'Shifted again', memberIds: [memberId] })
})

it('of two groups given one name at the same moment, one is made', async () => {
  const answers = await Promise.all(['Twins', 'twins'].map((name) => owner.post(ws('/groups'), { name })))
  expect(answers.map((res) => res.status).sort((a, b) => a - b)).toEqual([200, 409])
  const other = await makeGroup('Other')
  expect((await owner.patch(ws(`/groups/${other}`), { name: 'TWINS' })).status).toBe(409)
  expect((await owner.patch(ws(`/groups/${other}`), { name: 'OTHER' })).status).toBe(200)
})

it('folders go ten levels deep', async () => {
  let deepest = await makeFolder('Level 1')
  for (let level = 2; level <= 10; level++) deepest = await makeFolder(`Level ${level}`, deepest)
  const res = await owner.post(ws('/folders'), { name: 'Level 11', parentId: deepest })
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: 'folders go 10 levels deep at most' })
  const byAgent = await mcpCall('create_folder', { name: 'Level 11', parent_id: deepest })
  expect(byAgent).toEqual({ isError: true, text: 'Error: folders go 10 levels deep at most' })
})
