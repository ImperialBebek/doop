import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import WebSocket from 'ws'
import { DEFAULT_FRAME_STATUSES, frameStatusOf, type FrameStatus } from '../shared/frameStatuses.ts'
import type { Canvas, Frame, ServerMessage, WorkspaceSummary } from '../shared/types'
import { Client, startServer, type Server } from './harness.ts'

const TEAM: FrameStatus[] = [
  { id: 'todo', name: 'Backlog', color: '#9c9b99', category: 'draft' },
  { id: 'wip', name: 'In progress', color: '#6366f1', category: 'draft' },
  { id: 'rev', name: 'Ready for review', color: '#d97706', category: 'review' },
  { id: 'ok', name: 'Approved', color: '#16a34a', category: 'approved' },
  { id: 'shipped', name: 'Implemented', color: '#0177d3', category: 'done' },
]

describe('frame statuses (server)', () => {
  let server: Server
  let owner: Client
  let member: Client
  let agent: McpClient
  let workspaceId: string
  let canvasId: string

  async function json<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    return res.json() as Promise<T>
  }

  async function newFrame(name = 'Checkout'): Promise<Frame> {
    return json(await owner.post(`/api/canvases/${canvasId}/frames`, { name, html: `<h1>${name}</h1>` }))
  }

  async function setStatus(frame: Frame, statusId: string, client = owner): Promise<Response> {
    return client.put(`/api/frames/${frame.id}/approval`, { statusId, expectedUpdatedAt: frame.updatedAt })
  }

  /** Opens the canvas as the editor does. `lists` holds each list of statuses its room is sent. */
  async function openCanvas(id: string) {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const lists: FrameStatus[][] = []
    let joined = false
    ws.on('message', (data) => {
      const message = JSON.parse(socketText(data)) as ServerMessage
      if (message.type === 'init') joined = true
      if (message.type === 'frame-statuses') lists.push(message.statuses)
    })
    await new Promise<void>((resolve) => ws.once('open', resolve))
    ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId: `tab-${id}`, name: 'Status Owner', kind: 'user' }))
    await expect.poll(() => joined).toBe(true)
    return { lists, close: () => ws.close() }
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    const result = await agent.callTool({ name, arguments: args })
    const content = result.content as { type: string; text?: string }[]
    const text = content.find((item) => item.type === 'text')!.text!
    return { isError: !!result.isError, text, data: result.isError ? undefined : JSON.parse(text) }
  }

  beforeAll(async () => {
    server = await startServer()
    owner = await new Client(server).signUp('statuses-owner@test.dev', 'Status Owner')
    member = await new Client(server).signUp('statuses-member@test.dev', 'Status Member')
    workspaceId = (await json<{ id: string }>(await owner.post('/api/workspaces', { name: 'Acme' }))).id
    await json(await owner.post(`/api/workspaces/${workspaceId}/members`, { email: 'statuses-member@test.dev' }))
    canvasId = (await json<{ id: string }>(await owner.post('/api/canvases', { name: 'App', workspaceId }))).id
    const { secret } = await json<{ secret: string }>(await owner.post('/api/agent-keys', { name: 'Statuses agent' }))
    agent = new McpClient({ name: 'statuses-test', version: '1.0.0' })
    await agent.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.base), {
        requestInit: { headers: { Authorization: `Bearer ${secret}` } },
      }),
    )
  }, 60_000)

  afterAll(async () => {
    await agent?.close()
    await server?.stop()
  })

  it('starts on the defaults, for the workspace and its canvases', async () => {
    const summary = await json<WorkspaceSummary>(await owner.get(`/api/workspaces/${workspaceId}`))
    expect(summary.frameStatuses).toEqual(DEFAULT_FRAME_STATUSES)
    expect(summary.frameStatusesCustom).toBe(false)
    const canvas = await json<Canvas>(await owner.get(`/api/canvases/${canvasId}`))
    expect(canvas.frameStatuses).toEqual(DEFAULT_FRAME_STATUSES)
  })

  it('lets admins alone change them, refuses a broken list and tells open canvases', async () => {
    expect((await member.put(`/api/workspaces/${workspaceId}/frame-statuses`, { statuses: TEAM })).status).toBe(403)
    const refused = await owner.put(`/api/workspaces/${workspaceId}/frame-statuses`, { statuses: TEAM.slice(0, 4) })
    expect(refused.status).toBe(400)

    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const messages: ServerMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data))))
    try {
      await new Promise<void>((resolve) => ws.once('open', resolve))
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'statuses', name: 'Status Owner', kind: 'user' }))
      await expect.poll(() => messages.some((m) => m.type === 'init')).toBe(true)
      const summary = await json<WorkspaceSummary>(
        await owner.put(`/api/workspaces/${workspaceId}/frame-statuses`, { statuses: TEAM }),
      )
      expect(summary.frameStatuses.map((s) => s.id)).toEqual(TEAM.map((s) => s.id))
      expect(summary.frameStatusesCustom).toBe(true)
      await expect
        .poll(() => messages.find((m) => m.type === 'frame-statuses'))
        .toEqual({ type: 'frame-statuses', statuses: TEAM })
    } finally {
      ws.close()
    }
    const canvas = await json<Canvas>(await owner.get(`/api/canvases/${canvasId}`))
    expect(canvas.frameStatuses).toEqual(TEAM)
    expect(await json(await member.get(`/api/canvases/${canvasId}/frame-statuses`))).toEqual({ statuses: TEAM })
  })

  it('tells open canvases of statuses that were stored although the request failed after', async () => {
    const renamed = TEAM.map((status) => (status.id === 'todo' ? { ...status, name: 'Queue' } : status))
    const path = `/api/workspaces/${workspaceId}/frame-statuses`
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const messages: ServerMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data))))
    try {
      await new Promise<void>((resolve) => ws.once('open', resolve))
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'failing', name: 'Status Owner', kind: 'user' }))
      await expect.poll(() => messages.some((m) => m.type === 'init')).toBe(true)
      /* the answer counts the workspace's canvases, which cannot be read now */
      await server.sql('alter table canvases rename to canvases_away')
      try {
        expect((await owner.put(path, { statuses: renamed })).status).toBe(500)
      } finally {
        await server.sql('alter table canvases_away rename to canvases')
      }
      await expect
        .poll(() => messages.find((m) => m.type === 'frame-statuses'))
        .toEqual({ type: 'frame-statuses', statuses: renamed })
    } finally {
      ws.close()
      await owner.put(path, { statuses: TEAM })
    }
  })

  it('leaves an open canvas on the list stored last when admins save at once', async () => {
    const path = `/api/workspaces/${workspaceId}/frame-statuses`
    const tab = await openCanvas(canvasId)
    try {
      const saves = [1, 2, 3, 4, 5].map((n) => TEAM.map((s) => (s.id === 'todo' ? { ...s, name: `Queue ${n}` } : s)))
      await Promise.all(saves.map(async (statuses) => json(await owner.put(path, { statuses }))))
      await expect.poll(() => tab.lists.length).toBe(saves.length)
      const [row] = await server.sql(`select frame_statuses from workspaces where id = '${workspaceId}'`)
      expect(tab.lists.at(-1)).toEqual(row!.frame_statuses)
    } finally {
      tab.close()
      await owner.put(path, { statuses: TEAM })
    }
  })

  it('gives a canvas the statuses the database holds for its workspace', async () => {
    const statuses = async (id: string) =>
      (await json<{ statuses: FrameStatus[] }>(await owner.get(`/api/canvases/${id}/frame-statuses`))).statuses
    const personal = await json<{ id: string }>(await owner.post('/api/canvases', { name: 'Mine' }))
    const tab = await openCanvas(personal.id)
    try {
      expect(await statuses(personal.id)).toEqual(DEFAULT_FRAME_STATUSES)
      await json(await owner.put(`/api/canvases/${personal.id}/workspace`, { workspaceId }))
      await expect.poll(() => tab.lists.at(-1)).toEqual(TEAM)

      const byHand = TEAM.map((status) => (status.id === 'todo' ? { ...status, name: 'By hand' } : status))
      await server.sql(
        `update workspaces set frame_statuses = '${JSON.stringify(byHand)}'::jsonb where id = '${workspaceId}'`,
      )
      /* what is held of a workspace is read again after 10 s, or at once after a re-check */
      await fetch(`${server.base}/test/recheck-access`, { method: 'POST' })
      expect(await statuses(personal.id)).toEqual(byHand)
    } finally {
      tab.close()
      await owner.put(`/api/workspaces/${workspaceId}/frame-statuses`, { statuses: TEAM })
      await owner.delete(`/api/canvases/${personal.id}`)
    }
  })

  it('moves a frame through the workflow and reopens a sign-off when the design changes', async () => {
    const frame = await newFrame()
    const wip = await json<Frame>(await setStatus(frame, 'wip'))
    expect(wip.approval).toMatchObject({
      statusId: 'wip',
      category: 'draft',
      status: 'draft',
      approvedBy: 'Status Owner',
    })
    const shipped = await json<Frame>(await setStatus(wip, 'shipped'))
    expect(shipped.approval).toMatchObject({ statusId: 'shipped', category: 'done', status: 'ready_for_dev' })
    expect((await setStatus(shipped, 'nope')).status).toBe(400)

    const edited = await json<Frame>(await owner.patch(`/api/frames/${frame.id}`, { html: '<h1>Changed</h1>' }))
    expect(edited.approval).toMatchObject({ category: 'review', status: 'needs_review', reopened: true })
    expect(edited.approval?.statusId).toBeUndefined()

    /* the first draft status clears the record, as moving to draft always did */
    const back = await json<Frame>(await setStatus(edited, 'todo'))
    expect(back.approval).toBeNull()
  })

  it('still reads the older ready_for_dev / draft toggle', async () => {
    const frame = await newFrame('Legacy')
    const res = await owner.put(`/api/frames/${frame.id}/approval`, {
      status: 'ready_for_dev',
      expectedUpdatedAt: frame.updatedAt,
    })
    expect((await json<Frame>(res)).approval).toMatchObject({ statusId: 'ok', category: 'approved' })
  })

  it('lets agents set a status by name and filter get_canvas by status', async () => {
    const frame = await newFrame('Agent screen')
    const set = await callTool('set_frame_approval', {
      frame_id: frame.id,
      status: 'implemented',
      agent_name: 'Claude',
    })
    expect(set.data).toMatchObject({ ok: true, status: 'Implemented', frame: { status: 'Implemented' } })
    expect(set.data.frame).toMatchObject({ statusCategory: 'done', approvalStatus: 'ready_for_dev' })

    const unknown = await callTool('set_frame_approval', {
      frame_id: frame.id,
      status: 'Blocked',
      agent_name: 'Claude',
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('“In progress” (draft)')

    const canvas = await callTool('get_canvas', { canvas_id: canvasId, agent_name: 'Claude', status: 'done' })
    expect(canvas.data.frameStatuses).toEqual(TEAM.map(({ id, name, category }) => ({ id, name, category })))
    expect(canvas.data.frames).toMatchObject([{ id: frame.id }])
    const byName = await callTool('get_canvas', { canvas_id: canvasId, agent_name: 'Claude', status: 'Implemented' })
    expect(byName.data.frames).toMatchObject([{ id: frame.id }])
    expect((await callTool('get_canvas', { canvas_id: canvasId, status: 'Blocked' })).isError).toBe(true)

    /* a frame moved to a review status reads as needs_review to older agents, and the older filter finds it */
    const inReview = await newFrame('Review screen')
    await callTool('set_frame_approval', { frame_id: inReview.id, status: 'review', agent_name: 'Claude' })
    const older = await callTool('get_canvas', { canvas_id: canvasId, approval_status: 'needs_review' })
    expect(older.data.frames).toEqual([
      expect.objectContaining({ id: inReview.id, statusCategory: 'review', approvalStatus: 'needs_review' }),
    ])
  })

  it('goes back to the defaults, and frames in a status that is gone read as the first of its category', async () => {
    const frame = await newFrame('Kept')
    await json(await setStatus(frame, 'wip'))
    await json(await owner.put(`/api/workspaces/${workspaceId}/frame-statuses`, { statuses: null }))
    const canvas = await json<Canvas>(await owner.get(`/api/canvases/${canvasId}`))
    expect(canvas.frameStatuses).toEqual(DEFAULT_FRAME_STATUSES)
    const kept = canvas.frames.find((f) => f.id === frame.id)!
    expect(frameStatusOf(kept.approval, canvas.frameStatuses!).name).toBe('Draft')
  })
})
