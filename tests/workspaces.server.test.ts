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

    const list = await (await owner.get('/api/workspaces')).json()
    expect(list.billing.enabled).toBe(false)
    expect(list.workspaces.map((w: { id: string }) => w.id)).toEqual([workspaceId])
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

    const detail = await (await owner.get(`/api/workspaces/${workspaceId}`)).json()
    expect(detail.memberCount).toBe(2)
    expect(detail.members.map((m: { role: string }) => m.role)).toEqual(['owner', 'member'])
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
    const list = await (await teammate.get('/api/canvases')).json()
    const row = list.find((c: { id: string }) => c.id === canvasId)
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
    const list = await (await teammate.get('/api/canvases')).json()
    expect(list.find((c: { id: string }) => c.id === personalId).workspaceId).toBe(workspaceId)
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
      const mine = (await list.json()).workspaces.find((ws: { id: string }) => ws.id === workspaceId)
      return [page.status, mine?.role, group.status]
    }
    const memberCount = async () => (await (await owner.get(`/api/workspaces/${workspaceId}`)).json()).memberCount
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
        const type = (JSON.parse(String(data)) as { type: string }).type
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
})
