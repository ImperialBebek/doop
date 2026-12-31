import { socketText } from '../server/lib/socketText.ts'
import type { RouteAnswer } from '../shared/api'
import { afterAll, beforeAll, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, sharedServer, type Server } from './harness.ts'

/*
 * Who may open a canvas is what the database says: a change made there by hand (an operator's
 * fix, a script) holds, without a restart, and no save from the server's memory puts it back.
 */

let server: Server
let owner: Client
let canvasId: string
let frameId: string

beforeAll(async () => {
  server = await sharedServer()
  owner = await new Client(server).signUp('access-db-owner@test.dev', 'Owner')
  canvasId = (await (await owner.post('/api/canvases', { name: 'Shared' })).json()).id
  frameId = (await (await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'F1' })).json()).id
}, 70_000)

afterAll(() => server?.stop())

const accessRow = async () =>
  (await server.sql(`select owner_id, link_access from canvases where id = '${canvasId}'`))[0]

it('keeps a share link closed in the database through the next edit', async () => {
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'edit' })).status).toBe(200)
  await server.settleWrites()
  expect(await accessRow()).toMatchObject({ link_access: 'edit' })

  await server.sql(`update canvases set link_access = null where id = '${canvasId}'`)
  expect((await owner.patch(`/api/frames/${frameId}`, { name: 'Edited' })).status).toBe(200)
  expect((await owner.patch(`/api/canvases/${canvasId}`, { name: 'Renamed' })).status).toBe(200)
  await server.settleWrites()

  expect(await accessRow()).toMatchObject({ link_access: null })
})

it('writes only the access column a change makes, leaving the others as the database has them', async () => {
  const moved = (await (await owner.post('/api/canvases', { name: 'Moved' })).json()).id
  expect((await owner.patch(`/api/canvases/${moved}`, { linkAccess: 'edit' })).status).toBe(200)
  await server.settleWrites()
  await server.sql(`update canvases set link_access = null where id = '${moved}'`)

  const workspaceId = (await (await owner.post('/api/workspaces', { name: 'Studio' })).json()).id
  expect((await owner.put(`/api/canvases/${moved}/workspace`, { workspaceId })).status).toBe(200)
  await server.settleWrites()

  const [row] = await server.sql(`select link_access, workspace_id from canvases where id = '${moved}'`)
  expect(row).toMatchObject({ link_access: null, workspace_id: workspaceId })
})

it('closes a share link once the database does, with no restart', async () => {
  const visitor = await new Client(server).signUp('visitor@test.dev', 'Visitor')
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
  expect((await visitor.get(`/api/canvases/${canvasId}`)).status).toBe(200)

  await server.sql(`update canvases set link_access = null where id = '${canvasId}'`)

  /* at once for a request that reads it afresh, and within the 10 s a person's read is kept */
  await expect
    .poll(async () => (await visitor.get(`/api/canvases/${canvasId}`)).status, { timeout: 15_000, interval: 500 })
    .toBe(403)
  expect(await visitor.joinWs(canvasId)).toEqual({ kind: 'closed', code: 4403 })
})

it('lets in a workspace member added in the database, with no restart', async () => {
  const workspaceId = (await (await owner.post('/api/workspaces', { name: 'Studio' })).json()).id
  const inWorkspace = (await (await owner.post('/api/canvases', { name: 'Team', workspaceId })).json()).id
  const joiner = await new Client(server).signUp('joiner@test.dev', 'Joiner')
  const joinerId = (await (await joiner.get('/api/me')).json()).id
  await server.settleWrites()

  await server.sql(
    `insert into workspace_members (workspace_id, user_id, role, added_by, added_at)
     values ('${workspaceId}', '${joinerId}', 'member', '${joinerId}', 0)`,
  )

  expect((await joiner.get(`/api/canvases/${inWorkspace}`)).status).toBe(200)
  expect(await joiner.joinWs(inWorkspace)).toEqual({ kind: 'init' })
  expect(await listed(joiner)).toContain(inWorkspace)
})

const listed = async (client: Client) =>
  ((await (await client.get('/api/canvases')).json()) as { id: string }[]).map((canvas) => canvas.id)

it('lists a canvas the moment it is made, renamed or deleted', async () => {
  const made = (await (await owner.post('/api/canvases', { name: 'Just made' })).json()).id
  const [first] = (await (await owner.get('/api/canvases')).json()) as { id: string; name: string }[]
  expect(first).toMatchObject({ id: made, name: 'Just made' })

  expect((await owner.patch(`/api/canvases/${made}`, { name: 'Just renamed' })).status).toBe(200)
  const [renamed] = (await (await owner.get('/api/canvases')).json()) as { id: string; name: string }[]
  expect(renamed).toMatchObject({ id: made, name: 'Just renamed' })

  expect((await owner.delete(`/api/canvases/${made}`)).status).toBe(200)
  expect(await listed(owner)).not.toContain(made)
})

it('counts a workspace’s canvases as the database files them', async () => {
  const workspaceId = (await (await owner.post('/api/workspaces', { name: 'Counted' })).json()).id
  const canvasCount = async () =>
    (await (await owner.get(`/api/workspaces/${workspaceId}`)).json()).canvasCount as number
  expect(await canvasCount()).toBe(0)
  const filed = (await (await owner.post('/api/canvases', { name: 'Filed by hand' })).json()).id
  await server.settleWrites()

  await server.sql(`update canvases set workspace_id = '${workspaceId}' where id = '${filed}'`)

  expect(await canvasCount()).toBe(1)
})

/** Join a canvas's room and stay: resolves on its first full state, with how the socket ends. */
function stayIn(client: Client, canvas: string): Promise<{ closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)))
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId: canvas, clientId: 'stay', name: 's', kind: 'user' })),
    )
    ws.on('message', (data) => {
      if (JSON.parse(socketText(data)).type === 'init') resolve({ closed })
    })
    ws.on('error', reject)
  })
}

it('closes an open room on the access re-check once the database takes access away', async () => {
  const visitor = await new Client(server).signUp('watcher@test.dev', 'Watcher')
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
  const { closed } = await stayIn(visitor, canvasId)

  await server.sql(`update canvases set link_access = null where id = '${canvasId}'`)
  /* what the server does every 30 s, now */
  expect((await fetch(`${server.base}/test/recheck-access`, { method: 'POST' })).status).toBe(200)

  expect(await closed).toBe(4403)
})

it('closes a link opened in the database when its workspace stops sharing, for good', async () => {
  const workspaceId = (await (await owner.post('/api/workspaces', { name: 'Closed shop' })).json()).id
  const kept = (await (await owner.post('/api/canvases', { name: 'Kept', workspaceId })).json()).id
  await server.settleWrites()
  await server.sql(`update canvases set link_access = 'view', published_at = 1 where id = '${kept}'`)

  expect((await owner.patch(`/api/workspaces/${workspaceId}`, { linkSharing: 'off' })).status).toBe(200)
  expect((await owner.patch(`/api/workspaces/${workspaceId}`, { linkSharing: 'allowed' })).status).toBe(200)

  const [row] = await server.sql(`select link_access, published_at from canvases where id = '${kept}'`)
  expect(row).toMatchObject({ link_access: null, published_at: null })
})

it('deletes the canvases and invites of an account as the database has them, rows the server never loaded too', async () => {
  const leaving = await new Client(server).signUp('leaving@test.dev', 'Leaving')
  const leavingId = (await (await leaving.get('/api/me')).json()).id
  const ownerId = (await (await owner.get('/api/me')).json()).id
  await server.settleWrites()
  /* rows the server never loaded: one only they reach, and one of the owner's they are invited to */
  await server.sql(
    `insert into canvases (id, name, owner_id, created_at, updated_at) values
     ('unheld-theirs', 'Theirs', '${leavingId}', 0, 0), ('unheld-shared', 'Shared', '${ownerId}', 0, 0)`,
  )
  await server.sql(
    `insert into canvas_members (canvas_id, user_id, added_by, added_at)
     values ('unheld-shared', '${leavingId}', '${ownerId}', 0)`,
  )

  await server.sql(
    `INSERT INTO memory_references (id, canvas_id, frame_id, title, html, width, height, pinned_by, pinned_at)
     VALUES ('departing-pin', 'unheld-theirs', 'gone', 'Private', '<p>Draft</p>', 40, 30, 'Leaving', 1)`,
  )
  expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)

  await server.settleWrites()
  expect(await server.sql("SELECT id FROM memory_references WHERE canvas_id = 'unheld-theirs'")).toEqual([])

  /* their first canvas (held) and the unheld one are gone; the shared one stays, without them */
  expect(await server.sql(`select id from canvases where owner_id = '${leavingId}'`)).toEqual([])
  expect(await server.sql(`select id from canvases where id = 'unheld-shared'`)).toEqual([{ id: 'unheld-shared' }])
  expect(await server.sql(`select canvas_id from canvas_members where user_id = '${leavingId}'`)).toEqual([])
})

it('deletes what an account made for itself, while a canvas it shared goes on', async () => {
  const leaving = await new Client(server).signUp('leaving-rows@test.dev', 'Leaving')
  const leavingId = (await (await leaving.get('/api/me')).json()).id
  const { id: shared } = await (await leaving.post('/api/canvases', { name: 'Goes on' })).json()
  const made = async <T = unknown>(path: string, body: unknown) => {
    const answer = await leaving.post(path, body)
    expect(answer.status).toBe(200)
    return answer.json() as Promise<T>
  }
  await made(`/api/canvases/${shared}/members`, { email: 'access-db-owner@test.dev' })
  await made('/api/agent-keys', { name: 'laptop' })
  await server.sql(
    `insert into webhooks (id, user_id, url, secret, events, created_at)
     values ('left-hook', '${leavingId}', 'https://hooks.example.com/', 'sealed', '[]', 0)`,
  )
  const step = { type: 'agent', prompt: 'Review it', roles: ['ux'], canvasId: shared }
  const automation = await made<RouteAnswer<'POST /api/automations'>>('/api/automations', {
    name: 'Weekly',
    steps: [step],
  })
  /* a run of it with its card at work: the test server has no model to start one */
  await server.sql(
    `insert into tasks (id, canvas_id, agent_name, color, status, started_at, queued_by, queued_by_user_id, pipeline, stage)
     values ('left-card', '${shared}', 'Doop', '#0177d3', 'Review it', 1, 'Weekly', '${leavingId}', 'ux', 0)`,
  )
  const state = { stepIndex: 0, steps: automation.steps, taskId: 'left-card', sources: [], links: [], summaries: [] }
  await server.sql(
    `insert into automation_runs (id, automation_id, started_at, status, state)
     values ('left-run', '${automation.id}', 1, 'running', '${JSON.stringify(state)}')`,
  )
  const card = () =>
    server.sql(
      `select ended_at is null and failed_at is null as open, failure_reason from tasks where canvas_id = '${shared}'`,
    )
  expect(await card()).toMatchObject([{ open: true }])
  await server.sql(
    `insert into model_accounts (user_id, kind, api_key, connected_at, updated_at)
     values ('${leavingId}', 'openai-key', 'sealed', 0, 0)`,
  )
  await server.sql(
    `insert into agent_feedback (id, at, kind, source, category, message, user_id)
     values ('left-report', 0, 'issue', 'mcp', 'bug', 'It broke', '${leavingId}')`,
  )

  expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)

  const left = await server.sql(
    `select (select count(*)::int from agent_keys where user_id = '${leavingId}') as keys,
            (select count(*)::int from webhooks where user_id = '${leavingId}') as webhooks,
            (select count(*)::int from model_accounts where user_id = '${leavingId}') as accounts,
            (select count(*)::int from automations where owner_id = '${leavingId}') as automations,
            (select count(*)::int from automation_runs where automation_id = '${automation.id}') as runs`,
  )
  expect(left).toEqual([{ keys: 0, webhooks: 0, accounts: 0, automations: 0, runs: 0 }])
  expect(await server.sql("select message, user_id from agent_feedback where id = 'left-report'")).toEqual([
    { message: 'It broke', user_id: null },
  ])
  expect(await card()).toEqual([{ open: false, failure_reason: 'The automation was deleted' }])
  expect((await owner.get(`/api/canvases/${shared}`)).status).toBe(200)
})

it('answers an error and leaves access as it was when the database refuses the change', async () => {
  const refused = (await (await owner.post('/api/canvases', { name: 'Refused' })).json()).id
  /* the server is shared with other files (sharedServer()): only this canvas refuses, and the
     finally drops whatever was made */
  try {
    await server.sql(
      `create function refuse_link() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`,
    )
    await server.sql(
      `create trigger refuse_link before update of link_access on canvases for each row when (old.id = '${refused}') execute function refuse_link()`,
    )
    const answer = await owner.patch(`/api/canvases/${refused}`, { linkAccess: 'view' })
    expect(answer.status).toBe(503)
    expect(await answer.json()).toMatchObject({ code: 'access_not_saved' })
  } finally {
    await server.sql('drop trigger if exists refuse_link on canvases')
    await server.sql('drop function if exists refuse_link()')
  }

  expect((await (await owner.get(`/api/canvases/${refused}`)).json()).linkAccess).toBeUndefined()
  const [row] = await server.sql(`select link_access from canvases where id = '${refused}'`)
  expect(row).toMatchObject({ link_access: null })
})
