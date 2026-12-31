import { socketText } from '../server/lib/socketText.ts'
import type { RouteAnswer } from '../shared/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Shared workspaces on a self-hosted instance (no Stripe): every workspace
 * is active, membership grants access to every canvas on its top level, and
 * the per-canvas rules keep working around it. Real server, real database.
 * Folders and groups: folders.server.test.ts.
 */

let server: Server

beforeAll(async () => {
  server = await startServer()
}, 70_000)

afterAll(() => server?.stop())

describe('workspaces (self-hosted, billing off)', () => {
  let owner: Client
  let teammate: Client
  let stranger: Client
  let teammateId: string
  let strangerId: string
  let workspaceId: string
  let canvasId: string
  let personalId: string

  beforeAll(async () => {
    owner = new Client(server)
    teammate = new Client(server)
    stranger = new Client(server)
    await owner.signUp('ws-owner@test.dev', 'Owner')
    await teammate.signUp('ws-mate@test.dev', 'Mate')
    await stranger.signUp('ws-stranger@test.dev', 'Stranger')
    teammateId = (await (await teammate.get('/api/me')).json()).id
    strangerId = (await (await stranger.get('/api/me')).json()).id
  })

  it('creates a workspace that is active without Stripe', async () => {
    const res = await owner.post('/api/workspaces', { name: 'Acme Design' })
    const ws = await res.json()
    expect(res.status, JSON.stringify(ws)).toBe(200)
    workspaceId = ws.id
    expect(ws.role).toBe('owner')
    expect(ws.active).toBe(true)
    expect(ws.status).toBe('inactive')
    expect(ws.memberCount).toBe(1)

    const list: RouteAnswer<'GET /api/workspaces'> = await (await owner.get('/api/workspaces')).json()
    expect(list.billing.enabled).toBe(false)
    expect(list.workspaces.map((w) => w.id)).toEqual([workspaceId])
    const me = await (await owner.get('/api/me')).json()
    expect(me.plan).toBe('free')
  })

  it('hides the workspace from non-members', async () => {
    expect((await stranger.get(`/api/workspaces/${workspaceId}`)).status).toBe(404)
    expect((await stranger.patch(`/api/workspaces/${workspaceId}`, { name: 'Mine now' })).status).toBe(404)
  })

  it('adds an existing account as a member and invites an unknown email', async () => {
    const add = await owner.post(`/api/workspaces/${workspaceId}/members`, { email: 'ws-mate@test.dev' })
    const body = await add.json()
    expect(add.status, JSON.stringify(body)).toBe(200)
    expect(body.member.userId).toBe(teammateId)
    expect(body.member.role).toBe('member')

    const invite = await owner.post(`/api/workspaces/${workspaceId}/members`, {
      email: 'Later@Test.dev',
      role: 'admin',
    })
    const pending = await invite.json()
    expect(invite.status).toBe(200)
    expect(pending.invite.email).toBe('later@test.dev')
    expect(pending.invite.role).toBe('admin')

    const detail: RouteAnswer<'GET /api/workspaces/:id'> = await (
      await owner.get(`/api/workspaces/${workspaceId}`)
    ).json()
    expect(detail.memberCount).toBe(2)
    expect(detail.members.map((m) => m.role)).toEqual(['owner', 'member'])
    expect(detail.invites).toHaveLength(1)
    /* members see the people, not the pending invites */
    const asMate = await (await teammate.get(`/api/workspaces/${workspaceId}`)).json()
    expect(asMate.role).toBe('member')
    expect(asMate.invites).toEqual([])
  })

  it('a member cannot invite, an admin can', async () => {
    expect((await teammate.post(`/api/workspaces/${workspaceId}/members`, { email: 'x@test.dev' })).status).toBe(403)
    expect((await owner.patch(`/api/workspaces/${workspaceId}/members/${teammateId}`, { role: 'admin' })).status).toBe(
      200,
    )
    expect((await owner.patch(`/api/workspaces/${workspaceId}/members/${teammateId}`, { role: 'owner' })).status).toBe(
      400,
    )
    const res = await teammate.post(`/api/workspaces/${workspaceId}/members`, { email: 'ws-stranger@test.dev' })
    expect(res.status).toBe(200)
    /* and back to member for the rest of the suite */
    expect((await owner.patch(`/api/workspaces/${workspaceId}/members/${teammateId}`, { role: 'member' })).status).toBe(
      200,
    )
    expect((await owner.delete(`/api/workspaces/${workspaceId}/members/${strangerId}`)).status).toBe(200)
  })

  it('an invited email joins on signup', async () => {
    const later = new Client(server)
    await later.signUp('later@test.dev', 'Later')
    const mine = await (await later.get('/api/workspaces')).json()
    expect(mine.workspaces).toHaveLength(1)
    expect(mine.workspaces[0].role).toBe('admin')
    const detail = await (await owner.get(`/api/workspaces/${workspaceId}`)).json()
    expect(detail.invites).toEqual([])
    expect(detail.memberCount).toBe(3)
  })

  it('every member opens a workspace canvas — REST and WebSocket', async () => {
    const created = await owner.post('/api/canvases', { name: 'Brand site', workspaceId })
    const canvas = await created.json()
    expect(created.status, JSON.stringify(canvas)).toBe(200)
    canvasId = canvas.id
    expect(canvas.workspaceId).toBe(workspaceId)

    expect((await teammate.get(`/api/canvases/${canvasId}`)).status).toBe(200)
    expect(await teammate.joinWs(canvasId)).toEqual({ kind: 'init' })
    expect((await stranger.get(`/api/canvases/${canvasId}`)).status).toBe(403)
    expect(await stranger.joinWs(canvasId)).toEqual({ kind: 'closed', code: 4403 })

    /* it lands on the teammate's dashboard, tagged with its workspace */
    const list: RouteAnswer<'GET /api/canvases'> = await (await teammate.get('/api/canvases')).json()
    const row = list.find((c) => c.id === canvasId)!
    expect(row.workspaceId).toBe(workspaceId)
    expect(row.shared).toBe(true)
    const ws = await (await owner.get(`/api/workspaces/${workspaceId}`)).json()
    expect(ws.canvasCount).toBe(1)
  })

  it('creating in a workspace you are not in is a 404, not a leak', async () => {
    expect((await stranger.post('/api/canvases', { name: 'Sneak', workspaceId })).status).toBe(404)
  })

  it('moves a personal canvas in and out', async () => {
    personalId = (await (await teammate.post('/api/canvases', { name: 'Mine' })).json()).id
    expect((await owner.get(`/api/canvases/${personalId}`)).status).toBe(403)

    expect(
      (
        await teammate.req(`/api/canvases/${personalId}/workspace`, {
          method: 'PUT',
          body: JSON.stringify({ workspaceId }),
        })
      ).status,
    ).toBe(200)
    expect((await owner.get(`/api/canvases/${personalId}`)).status).toBe(200)

    /* a plain member cannot move someone else's canvas out; the owner can */
    const moved = await owner.req(`/api/canvases/${canvasId}/workspace`, {
      method: 'PUT',
      body: JSON.stringify({ workspaceId: null }),
    })
    expect(moved.status).toBe(200)
    expect((await teammate.get(`/api/canvases/${canvasId}`)).status).toBe(403)
    expect(
      (
        await teammate.req(`/api/canvases/${canvasId}/workspace`, {
          method: 'PUT',
          body: JSON.stringify({ workspaceId }),
        })
      ).status,
    ).toBe(403)
    /* and back in for the rest of the suite */
    expect(
      (await owner.req(`/api/canvases/${canvasId}/workspace`, { method: 'PUT', body: JSON.stringify({ workspaceId }) }))
        .status,
    ).toBe(200)
  })

  it('a workspace admin cannot re-home a member’s canvas into another workspace', async () => {
    const other = (await (await owner.post('/api/workspaces', { name: 'Elsewhere' })).json()).id
    /* the owner is an admin where the canvas lives and a member of the target */
    const grab = await owner.req(`/api/canvases/${personalId}/workspace`, {
      method: 'PUT',
      body: JSON.stringify({ workspaceId: other }),
    })
    expect(grab.status).toBe(403)
    const list: RouteAnswer<'GET /api/canvases'> = await (await teammate.get('/api/canvases')).json()
    expect(list.find((c) => c.id === personalId)?.workspaceId).toBe(workspaceId)
    /* the canvas owner is not in that workspace, so it is not even visible to them */
    const stray = await teammate.req(`/api/canvases/${personalId}/workspace`, {
      method: 'PUT',
      body: JSON.stringify({ workspaceId: other }),
    })
    expect(stray.status).toBe(404)
  })

  it('a workspace admin may delete a member’s canvas in the workspace', async () => {
    const scratch = (await (await teammate.post('/api/canvases', { name: 'Scratch', workspaceId })).json()).id
    expect((await stranger.delete(`/api/canvases/${scratch}`)).status).toBe(403)
    expect((await owner.delete(`/api/canvases/${scratch}`)).status).toBe(200)
  })

  it('removing a member revokes their access; leaving works; the owner cannot leave', async () => {
    expect((await owner.delete(`/api/workspaces/${workspaceId}/members/${teammateId}`)).status).toBe(200)
    expect((await teammate.get(`/api/canvases/${canvasId}`)).status).toBe(403)
    /* the canvas they made in the workspace stays the workspace's: they lose it too */
    expect((await teammate.get(`/api/canvases/${personalId}`)).status).toBe(403)
    expect((await owner.get(`/api/canvases/${personalId}`)).status).toBe(200)
    expect((await teammate.get(`/api/workspaces/${workspaceId}`)).status).toBe(404)

    await owner.post(`/api/workspaces/${workspaceId}/members`, { email: 'ws-mate@test.dev' })
    expect((await teammate.delete(`/api/workspaces/${workspaceId}/members/${teammateId}`)).status).toBe(200)
    expect((await teammate.get(`/api/workspaces/${workspaceId}`)).status).toBe(404)
    const ownerId = (await (await owner.get('/api/me')).json()).id
    expect((await owner.delete(`/api/workspaces/${workspaceId}/members/${ownerId}`)).status).toBe(400)
  })

  it('goes by the members the database holds', async () => {
    const seenByTeammate = async () => {
      const [page, list, group] = await Promise.all([
        teammate.get(`/api/workspaces/${workspaceId}`),
        teammate.get('/api/workspaces'),
        teammate.post(`/api/workspaces/${workspaceId}/groups`, { name: 'By hand' }),
      ])
      const { workspaces }: RouteAnswer<'GET /api/workspaces'> = await list.json()
      const mine = workspaces.find((ws) => ws.id === workspaceId)
      return [page.status, mine?.role, group.status]
    }
    const memberCount = async () =>
      (await (await owner.get(`/api/workspaces/${workspaceId}`)).json()).memberCount as number
    const theirs = `workspace_id = '${workspaceId}' and user_id = '${teammateId}'`
    const before = await memberCount()

    expect(await seenByTeammate()).toEqual([404, undefined, 404])
    await server.sql(
      `insert into workspace_members (workspace_id, user_id, role, added_by, added_at)
       values ('${workspaceId}', '${teammateId}', 'member', 'by-hand', 1)`,
    )
    expect(await seenByTeammate()).toEqual([200, 'member', 403])
    expect(await memberCount()).toBe(before + 1)
    await server.sql(`update workspace_members set role = 'admin' where ${theirs}`)
    expect(await seenByTeammate()).toEqual([200, 'admin', 200])
    await server.sql(`delete from workspace_members where ${theirs}`)
    expect(await seenByTeammate()).toEqual([404, undefined, 404])
    expect(await memberCount()).toBe(before)
  })

  it('goes by the name and settings the database holds', async () => {
    const path = `/api/workspaces/${workspaceId}`
    const byHand = (set: string) => server.sql(`update workspaces set ${set} where id = '${workspaceId}'`)
    const { name } = await (await owner.get(path)).json()
    const canvas = await (await owner.post('/api/canvases', { name: 'Shared', workspaceId })).json()
    const share = async () => (await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'view' })).status

    expect(await share()).toBe(200)
    await byHand(`name = 'By hand', link_sharing = 'off', personal_canvases = 'off', approvals = 'approvers'`)
    try {
      const set = { name: 'By hand', linkSharing: 'off', personalCanvases: 'off', approvals: 'approvers' }
      expect(await (await owner.get(path)).json()).toMatchObject(set)
      const { workspaces } = await (await owner.get('/api/workspaces')).json()
      expect(workspaces).toContainEqual(expect.objectContaining({ id: workspaceId, ...set }))
      expect(await share()).toBe(403)
      /* it keeps every canvas now */
      expect((await owner.put(`/api/canvases/${canvas.id}/workspace`, { workspaceId: null })).status).toBe(403)
    } finally {
      await byHand(`name = '${name}', link_sharing = null, personal_canvases = null, approvals = null`)
      await owner.delete(`/api/canvases/${canvas.id}`)
    }
    expect(await (await owner.get(path)).json()).toMatchObject({ name, linkSharing: 'allowed', approvals: 'editors' })
  })

  it('says so and changes nothing when a setting is not stored', async () => {
    const path = `/api/workspaces/${workspaceId}`
    const statuses = DEFAULT_FRAME_STATUSES.map((status) => ({ ...status, name: `Our ${status.name}` }))
    const change = { name: 'Never stored', libraryPublish: 'admins', personalCanvases: 'off' }
    const row = () => server.sql(`select * from workspaces where id = '${workspaceId}'`)
    const [detail, stored] = [await (await owner.get(path)).json(), await row()]

    await server.sql(`alter table workspaces add constraint refused check (false) not valid`)
    try {
      for (const answer of [await owner.patch(path, change), await owner.put(`${path}/frame-statuses`, { statuses })]) {
        expect(answer.status).toBe(503)
        expect(await answer.json()).toMatchObject({ code: 'not_saved' })
      }
    } finally {
      await server.sql(`alter table workspaces drop constraint refused`)
    }
    expect(await (await owner.get(path)).json()).toEqual(detail)
    expect(await row()).toEqual(stored)

    expect(await (await owner.patch(path, change)).json()).toMatchObject(change)
    expect(await row()).toEqual([
      expect.objectContaining({ name: 'Never stored', library_publish: 'admins', personal_canvases: 'off' }),
    ])
    /* a name that is none is not taken for one, and leaves the rest as it was */
    expect(await (await owner.patch(path, { name: '', approvals: 'editors' })).json()).toMatchObject(change)
    const back = { name: detail.name, libraryPublish: 'everyone', personalCanvases: 'allowed' }
    expect(await (await owner.patch(path, back)).json()).toMatchObject(back)
  })

  it('survives a restart', async () => {
    const billing = { status: 'active', plan: 'team', interval: 'year', seats: 5, seatsBought: 4 }
    await server.sql(`update workspaces set seats_bought = 4 where id = '${workspaceId}'`)
    await server.sql(
      `insert into stripe_subscriptions (id, status, interval, quantity) values ('sub_1', 'active', 'year', 5)`,
    )
    await server.sql(
      `insert into workspace_subscriptions (workspace_id, plan, stripe_subscription_id, created_at)
       values ('${workspaceId}', 'team', 'sub_1', 1)`,
    )
    await server.stop({ keepData: true })
    server = await startServer({}, server.dataDir)
    const detail = await (await owner.get(`/api/workspaces/${workspaceId}`)).json()
    expect(detail).toMatchObject(billing)
    expect(detail.name).toBe('Acme Design')
    expect(detail.memberCount).toBe(2)
    expect(detail.canvasCount).toBe(2)
  }, 70_000)

  it('deleting the workspace returns its canvases to their owners', async () => {
    /* a member with the owner's canvas open, never invited to it */
    expect((await owner.post(`/api/workspaces/${workspaceId}/members`, { email: 'ws-mate@test.dev' })).status).toBe(200)
    const room = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: teammate.header() } })
    const closed = new Promise<number>((done) => room.on('close', (code) => done(code)))
    const heard: string[] = []
    await new Promise<void>((joined) => {
      room.on('open', () =>
        room.send(JSON.stringify({ type: 'join', canvasId, clientId: 'mate', name: 'Mate', kind: 'user' })),
      )
      room.on('message', (data) => {
        const type = (JSON.parse(socketText(data)) as { type: string }).type
        if (type === 'init') joined()
        else heard.push(type)
      })
    })

    /* a member who is not its owner may not delete it */
    expect((await teammate.delete(`/api/workspaces/${workspaceId}`)).status).toBe(403)
    expect((await owner.delete(`/api/workspaces/${workspaceId}`)).status).toBe(200)
    /* the room keeps nobody the canvas is no longer shared with, and tells them nothing of its owner's team */
    expect(await closed).toBe(4403)
    expect(heard).not.toContain('team')
    expect((await owner.get(`/api/workspaces/${workspaceId}`)).status).toBe(404)
    const canvas = await (await owner.get(`/api/canvases/${canvasId}`)).json()
    expect(canvas.workspaceId).toBeUndefined()
    /* the teammate's canvas went back to them alone */
    expect((await owner.get(`/api/canvases/${personalId}`)).status).toBe(403)
    expect((await teammate.get(`/api/canvases/${personalId}`)).status).toBe(200)
  })

  it('deleting a workspace removes all it had, or nothing', async () => {
    const { id } = await (await owner.post('/api/workspaces', { name: 'Short lived' })).json()
    const at = (path: string) => `/api/workspaces/${id}${path}`
    const instructions = 'Check every screen against our brand guide.'
    const made = async <T = unknown>(res: Response) => {
      const answer: T = await res.json()
      expect(res.status, JSON.stringify(answer)).toBe(200)
      return answer
    }
    await made(await owner.post(at('/members'), { email: 'ws-mate@test.dev' }))
    await made(await owner.post(at('/members'), { email: 'ws-nobody@test.dev' }))
    const folder = await made<{ id: string }>(await owner.post(at('/folders'), { name: 'Campaigns' }))
    await made(await owner.post(at('/folders'), { name: 'Spring', parentId: folder.id }))
    const group = await made<{ id: string }>(await owner.post(at('/groups'), { name: 'Writers' }))
    await made(await owner.put(at(`/groups/${group.id}/members/${teammateId}`), {}))
    const grant = { principalType: 'group', principalId: group.id, role: 'edit' }
    await made(await owner.put(at(`/folders/${folder.id}/grants`), grant))
    const agent = { name: 'Keeper', handle: 'keeper', blurb: 'Keeps the brand', brief: instructions, color: '#112233' }
    await made(await owner.post(`/api/agents?workspace=${id}`, agent))
    const builtIn = (await made<{ id: string }[]>(await owner.get(`/api/agents/builtin?workspace=${id}`))).at(-1)!
    await made(await owner.patch(`/api/agents/builtin/${builtIn.id}?workspace=${id}`, { disabled: true }))
    const skill = { handle: 'brand', description: 'Our brand', body: instructions }
    await made(await owner.post(`/api/skills?workspace=${id}`, skill))
    await server.sql(
      `insert into fonts (id, workspace_id, family, weight, style, format, asset_id, ext, file_name, size, uploaded_by, created_at)
       values ('short-lived', '${id}', 'Acme Sans', '400', 'normal', 'woff2', 'a', 'woff2', 'a.woff2', 1, 'x', 1)`,
    )

    const rows = async () => {
      const [counts] = await server.sql(`select
        (select count(*)::int from workspaces where id = '${id}') as workspaces,
        (select count(*)::int from workspace_members where workspace_id = '${id}') as members,
        (select count(*)::int from workspace_invites where workspace_id = '${id}') as invites,
        (select count(*)::int from folders where workspace_id = '${id}') as folders,
        (select count(*)::int from folder_grants where folder_id = '${folder.id}') as grants,
        (select count(*)::int from user_groups where workspace_id = '${id}') as groups,
        (select count(*)::int from user_group_members where group_id = '${group.id}') as "groupMembers",
        (select count(*)::int from custom_agents where scope = 'ws:${id}') as agents,
        (select count(*)::int from agent_overrides where scope = 'ws:${id}') as "builtIns",
        (select count(*)::int from skills where scope = 'ws:${id}') as skills,
        (select count(*)::int from fonts where workspace_id = '${id}') as fonts`)
      return counts
    }
    const one = { workspaces: 1, invites: 1, grants: 1, groups: 1, groupMembers: 1 }
    const all = { ...one, members: 2, folders: 2, agents: 1, builtIns: 1, skills: 1, fonts: 1 }
    expect(await rows()).toEqual(all)

    /* a row that Postgres must not lose keeps the workspace, and all it has */
    await server.sql(`create table keeps_workspace (id text references workspaces (id))`)
    await server.sql(`insert into keeps_workspace values ('${id}')`)
    try {
      const refused = await owner.delete(at(''))
      expect(refused.status).toBe(500)
      expect(await refused.json()).toEqual({ error: 'could not delete the workspace — try again' })
    } finally {
      await server.sql(`drop table keeps_workspace`)
    }
    expect(await rows()).toEqual(all)
    expect((await teammate.get(at(''))).status).toBe(200)

    expect((await owner.delete(at(''))).status).toBe(200)
    expect(await rows()).toEqual(Object.fromEntries(Object.keys(all).map((table) => [table, 0])))
  })

  it('leaves an invite as it was when Postgres refuses to change it', async () => {
    const id = (await (await owner.post('/api/workspaces', { name: 'Refused' })).json()).id as string
    const at = (path: string) => `/api/workspaces/${id}${path}`
    const invited = async () => (await (await owner.get(at(''))).json()).invites as { id: string }[]
    await owner.post(at('/members'), { email: 'kept@test.dev', role: 'member' })
    const before = await invited()
    expect(before).toMatchObject([{ email: 'kept@test.dev', role: 'member' }])

    await server.sql(
      `create function refuse_invites() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`,
    )
    await server.sql(
      `create trigger refuse_invites before insert or update or delete on workspace_invites execute function refuse_invites()`,
    )
    try {
      for (const refused of [
        await owner.post(at('/members'), { email: 'new@test.dev' }),
        await owner.post(at('/members'), { email: 'kept@test.dev', role: 'admin' }),
        await owner.delete(at(`/invites/${before[0]!.id}`)),
      ]) {
        expect(refused.status).toBe(503)
        expect(await refused.json()).toMatchObject({ code: 'access_not_saved' })
      }
    } finally {
      await server.sql(`drop function refuse_invites cascade`)
    }
    expect(await invited()).toEqual(before)
    expect((await owner.delete(at(`/invites/${before[0]!.id}`))).status).toBe(200)
    expect(await invited()).toEqual([])
  })
})
