import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Folders, user groups, approvers and the personal-canvas switch, against the
 * real server: who opens, edits and approves a workspace canvas over REST, the
 * WebSocket room and MCP. See .context/reference/access.md
 */

let server: Server

beforeAll(async () => {
  server = await startServer()
}, 70_000)

afterAll(() => server?.stop())

type RoomMessage = { type: string; [key: string]: unknown }

/** The room's `init` for one person: the role and approver flag it carries, or how the join was closed. */
function joinRoom(client: Client, canvasId: string): Promise<{ role?: unknown; approver?: unknown; closed?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('ws join timed out'))
    }, 8000)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
    )
    ws.on('message', (raw) => {
      const message = JSON.parse(socketText(raw)) as RoomMessage
      if (message.type !== 'init') return
      clearTimeout(timer)
      const canvas = message.canvas as { role?: unknown; approver?: unknown }
      ws.close()
      resolve({ role: canvas.role, approver: canvas.approver })
    })
    ws.on('close', (code) => {
      clearTimeout(timer)
      resolve({ closed: code })
    })
    ws.on('error', () => {})
  })
}

/** Stays in the canvas's room after its `init`, and answers the code the server closes it with. */
function closedBy(client: Client, canvasId: string): Promise<{ joined: Promise<void>; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
  ws.on('open', () =>
    ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
  )
  const joined = new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => (JSON.parse(socketText(raw)) as RoomMessage).type === 'init' && resolve())
    ws.on('close', (code) => reject(new Error(`closed before init: ${code}`)))
  })
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
  return Promise.resolve({ joined, closed })
}

/** One stateless MCP tools/call, authenticated with an agent key. */
async function mcpCall(secret: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { result: { isError?: boolean; content: { text?: string }[] } }
  return { isError: !!body.result.isError, text: body.result.content.map((block) => block.text ?? '').join('\n') }
}

async function idOf(client: Client): Promise<string> {
  return (await (await client.get('/api/me')).json()).id as string
}

describe('folders and groups', () => {
  let owner: Client // the workspace's owner
  let admin: Client
  let marketer: Client
  let seller: Client
  let exec: Client
  let approverClient: Client
  let outsider: Client
  const ids: Record<string, string> = {}
  let workspaceId: string
  let marketingId: string
  let boardId: string
  let marketingCanvas: string
  let boardCanvas: string
  let marketerKey: string
  let approverKey: string
  let groupId: string

  const ws = (path = '') => `/api/workspaces/${workspaceId}${path}`
  const listed = async (client: Client) =>
    ((await (await client.get('/api/canvases')).json()) as { id: string }[]).map((c) => c.id)
  const roleOn = async (client: Client, canvasId: string) => {
    const res = await client.get(`/api/canvases/${canvasId}`)
    return res.status === 200 ? ((await res.json()) as { role: string }).role : res.status
  }

  beforeAll(async () => {
    owner = new Client(server)
    admin = new Client(server)
    marketer = new Client(server)
    seller = new Client(server)
    exec = new Client(server)
    approverClient = new Client(server)
    outsider = new Client(server)
    await owner.signUp('f-owner@test.dev', 'Owner')
    await admin.signUp('f-admin@test.dev', 'Admin')
    await marketer.signUp('f-marketer@test.dev', 'Marketer')
    await seller.signUp('f-seller@test.dev', 'Seller')
    await exec.signUp('f-exec@test.dev', 'Exec')
    await approverClient.signUp('f-approver@test.dev', 'Approver')
    await outsider.signUp('f-outsider@test.dev', 'Outsider')
    for (const [name, client] of Object.entries({ owner, admin, marketer, seller, exec, approverClient, outsider }))
      ids[name] = await idOf(client)
    workspaceId = (await (await owner.post('/api/workspaces', { name: 'Humane' })).json()).id
    await owner.post(ws('/members'), { email: 'f-admin@test.dev', role: 'admin' })
    for (const email of ['f-marketer@test.dev', 'f-seller@test.dev', 'f-exec@test.dev', 'f-approver@test.dev'])
      await owner.post(ws('/members'), { email })
    marketerKey = (await (await marketer.post('/api/agent-keys', { name: 'marketer-agent' })).json()).secret
    approverKey = (await (await approverClient.post('/api/agent-keys', { name: 'approver-agent' })).json()).secret
  })

  it('any member adds a folder, open to the whole workspace until an admin shares it', async () => {
    const res = await marketer.post(ws('/folders'), { name: 'Marketing' })
    const folder = await res.json()
    expect(res.status, JSON.stringify(folder)).toBe(200)
    expect(folder).toMatchObject({ name: 'Marketing', access: 'edit', role: 'edit', manage: false })
    marketingId = folder.id
    marketingCanvas = (await (await marketer.post('/api/canvases', { name: 'Ebook', folderId: marketingId })).json()).id
    expect(await roleOn(seller, marketingCanvas)).toBe('edit')
    /* a member cannot change who sees it */
    expect((await marketer.patch(ws(`/folders/${marketingId}`), { access: 'view' })).status).toBe(403)
    expect((await outsider.get(ws('/folders'))).status).toBe(404)
  })

  it('a group shares a folder: its members edit, everyone else views', async () => {
    const group = await (await admin.post(ws('/groups'), { name: 'Marketing team' })).json()
    groupId = group.id
    expect((await marketer.post(ws('/groups'), { name: 'Mine' })).status).toBe(403)
    expect((await admin.put(ws(`/groups/${groupId}/members/${ids.marketer}`), {})).status).toBe(200)
    expect((await admin.put(ws(`/groups/${groupId}/members/${ids.outsider}`), {})).status).toBe(404)

    expect((await admin.patch(ws(`/folders/${marketingId}`), { access: 'view' })).status).toBe(200)
    const shared = await admin.put(ws(`/folders/${marketingId}/grants`), {
      principalType: 'group',
      principalId: groupId,
      role: 'edit',
    })
    const detail = await shared.json()
    expect(shared.status, JSON.stringify(detail)).toBe(200)
    expect(detail.grants).toEqual([
      expect.objectContaining({ principalType: 'group', name: 'Marketing team', role: 'edit', memberCount: 1 }),
    ])

    expect(await roleOn(marketer, marketingCanvas)).toBe('edit')
    expect(await roleOn(seller, marketingCanvas)).toBe('view')
    expect((await seller.patch(`/api/canvases/${marketingCanvas}`, { name: 'Mine' })).status).toBe(403)
    expect(await joinRoom(seller, marketingCanvas)).toMatchObject({ role: 'view', approver: false })
    /* a viewer cannot add canvases to it */
    expect((await seller.post('/api/canvases', { name: 'Sneak', folderId: marketingId })).status).toBe(403)
  })

  it('leaving the group takes its access away', async () => {
    await admin.delete(ws(`/groups/${groupId}/members/${ids.marketer}`))
    expect(await roleOn(marketer, marketingCanvas)).toBe('view')
    await admin.put(ws(`/groups/${groupId}/members/${ids.marketer}`), {})
    expect(await roleOn(marketer, marketingCanvas)).toBe('edit')
  })

  it('a private folder is invisible outside the people it is shared with — REST, room, list and MCP', async () => {
    const board = await (await admin.post(ws('/folders'), { name: 'Board' })).json()
    boardId = board.id
    await admin.patch(ws(`/folders/${boardId}`), { access: 'none' })
    await admin.put(ws(`/folders/${boardId}/grants`), { principalType: 'user', principalId: ids.exec, role: 'edit' })
    boardCanvas = (await (await exec.post('/api/canvases', { name: 'Board deck', folderId: boardId })).json()).id

    expect(await roleOn(exec, boardCanvas)).toBe('edit')
    expect(await roleOn(admin, boardCanvas)).toBe('edit')
    expect(await roleOn(owner, boardCanvas)).toBe('edit')
    expect(await roleOn(marketer, boardCanvas)).toBe(403)
    expect(await joinRoom(marketer, boardCanvas)).toEqual({ closed: 4403 })
    expect(await listed(marketer)).not.toContain(boardCanvas)
    expect(await listed(exec)).toContain(boardCanvas)

    const folders = (await (await marketer.get(ws('/folders'))).json()).folders as { id: string }[]
    expect(folders.map((f) => f.id)).toEqual([marketingId])
    expect((await marketer.get(ws(`/folders/${boardId}`))).status).toBe(404)

    const read = await mcpCall(marketerKey, 'get_canvas', { canvas_id: boardCanvas, agent_name: 'Marketer agent' })
    expect(read.isError).toBe(true)
    const all = await mcpCall(marketerKey, 'list_canvases', {})
    expect(all.text).not.toContain(boardCanvas)
    expect(all.text).toContain(marketingCanvas)
    const listedFolders = await mcpCall(marketerKey, 'list_folders', {})
    expect(listedFolders.text).toContain(marketingId)
    expect(listedFolders.text).not.toContain(boardId)
  })

  it('a subfolder follows its top-level folder', async () => {
    const sub = await exec.post(ws('/folders'), { name: 'Q3', parentId: boardId })
    const folder = await sub.json()
    expect(sub.status, JSON.stringify(folder)).toBe(200)
    expect(folder).toMatchObject({ parentId: boardId, access: 'none', role: 'edit', manage: true })
    const deck = (await (await exec.post('/api/canvases', { name: 'Q3 deck', folderId: folder.id })).json()).id
    expect(await roleOn(marketer, deck)).toBe(403)
    /* sharing is set on the top folder only */
    expect((await admin.patch(ws(`/folders/${folder.id}`), { access: 'edit' })).status).toBe(400)
    /* a folder with something in it is not deleted */
    expect((await exec.delete(ws(`/folders/${folder.id}`))).status).toBe(409)
  })

  it('comments on a private canvas reach and mention only the people inside', async () => {
    const people = (await (await exec.get(`/api/canvases/${boardCanvas}/people`)).json()) as { id: string }[]
    const names = people.map((p) => p.id)
    expect(names).toContain(ids.exec)
    expect(names).toContain(ids.admin)
    expect(names).not.toContain(ids.marketer)
  })

  it('a library in a private folder serves that folder alone', async () => {
    const made = await exec.post(`/api/canvases/${boardCanvas}/components`, {
      name: 'BoardButton',
      html: '<button class="b">Go</button>',
      css: '.b { padding: 4px }',
    })
    expect(made.status, await made.clone().text()).toBe(200)
    expect((await exec.post(`/api/canvases/${boardCanvas}/library/publish`, {})).status).toBe(200)
    const offeredOn = async (client: Client, canvasId: string) =>
      (
        (await (await client.get(`/api/canvases/${canvasId}/component-libraries`)).json()) as {
          id: string
          library?: boolean
        }[]
      )
        .filter((entry) => entry.library)
        .map((entry) => entry.id)
    /* the rest of the workspace is not offered it, even someone who may see it */
    expect(await offeredOn(marketer, marketingCanvas)).not.toContain(boardCanvas)
    expect(await offeredOn(admin, marketingCanvas)).not.toContain(boardCanvas)
    const inside = (await (await exec.post('/api/canvases', { name: 'Board memo', folderId: boardId })).json()).id
    expect(await offeredOn(exec, inside)).toContain(boardCanvas)
    /* and the workspace's library page lists it only to the people inside */
    const listedTo = async (client: Client) =>
      ((await (await client.get(ws('/libraries'))).json()) as { id: string }[]).map((library) => library.id)
    expect(await listedTo(marketer)).not.toContain(boardCanvas)
    expect(await listedTo(exec)).toContain(boardCanvas)
    /* it follows the folder from the next request on: opened to the workspace, then closed again */
    await admin.patch(ws(`/folders/${boardId}`), { access: 'view' })
    expect(await offeredOn(marketer, marketingCanvas)).toContain(boardCanvas)
    await admin.patch(ws(`/folders/${boardId}`), { access: 'none' })
    expect(await offeredOn(marketer, marketingCanvas)).not.toContain(boardCanvas)
    expect((await exec.delete(`/api/canvases/${boardCanvas}/library`)).status).toBe(200)
    await exec.delete(`/api/canvases/${inside}`)
  })

  it('moving a canvas into a folder takes the right to add there', async () => {
    const loose = (await (await seller.post('/api/canvases', { name: 'Pitch', workspaceId })).json()).id
    expect((await seller.put(`/api/canvases/${loose}/folder`, { folderId: boardId })).status).toBe(403)
    expect((await seller.put(`/api/canvases/${loose}/folder`, { folderId: marketingId })).status).toBe(403)
    expect((await admin.put(`/api/canvases/${loose}/folder`, { folderId: boardId })).status).toBe(200)
    expect(await roleOn(seller, loose)).toBe(403)
  })

  it('an agent organises the workspace over MCP: folders, subfolders and where a canvas is filed', async () => {
    const adminKey = (await (await admin.post('/api/agent-keys', { name: 'admin-agent' })).json()).secret
    const sellerKey = (await (await seller.post('/api/agent-keys', { name: 'seller-agent' })).json()).secret

    /* a top-level folder names its workspace; a subfolder is in its parent's */
    expect((await mcpCall(marketerKey, 'create_folder', { name: 'Loose' })).isError).toBe(true)
    const top = await mcpCall(marketerKey, 'create_folder', { name: 'Campaigns', workspace_id: workspaceId })
    expect(top.isError, top.text).toBe(false)
    const campaigns = JSON.parse(top.text) as { id: string; role: string; can_add_canvases: boolean }
    expect(campaigns).toMatchObject({
      name: 'Campaigns',
      workspace_id: workspaceId,
      role: 'edit',
      can_add_canvases: true,
    })
    const nested = await mcpCall(marketerKey, 'create_folder', { name: 'Spring', parent_id: campaigns.id })
    expect(nested.isError, nested.text).toBe(false)
    const spring = JSON.parse(nested.text) as { id: string; parent_id: string }
    expect(spring.parent_id).toBe(campaigns.id)
    const seen = ((await (await seller.get(ws('/folders'))).json()).folders as { id: string }[]).map((f) => f.id)
    expect(seen).toEqual(expect.arrayContaining([campaigns.id, spring.id]))

    /* not under a folder the account cannot see, or may only view; not in a workspace it is not in */
    expect((await mcpCall(marketerKey, 'create_folder', { name: 'In', parent_id: boardId })).text).toContain(
      'no folder',
    )
    expect((await mcpCall(sellerKey, 'create_folder', { name: 'In', parent_id: marketingId })).text).toContain(
      'cannot add folders there',
    )
    const outsiderKey = (await (await outsider.post('/api/agent-keys', { name: 'outsider-agent' })).json()).secret
    expect((await mcpCall(outsiderKey, 'create_folder', { name: 'In', workspace_id: workspaceId })).isError).toBe(true)

    /* a top-level folder is a workspace admin's to rename and delete, a subfolder its editors' */
    expect((await mcpCall(marketerKey, 'update_folder', { folder_id: campaigns.id, name: 'Mine' })).isError).toBe(true)
    expect((await mcpCall(sellerKey, 'update_folder', { folder_id: boardId, name: 'Mine' })).text).toContain(
      'no folder',
    )
    const sorted = await mcpCall(marketerKey, 'update_folder', { folder_id: spring.id, name: 'Spring launch' })
    expect(sorted.isError, sorted.text).toBe(false)
    const renamed = await mcpCall(adminKey, 'update_folder', { folder_id: campaigns.id, name: 'Campaigns 2027' })
    expect(renamed.isError, renamed.text).toBe(false)
    expect((await mcpCall(marketerKey, 'list_folders', {})).text).toContain('Campaigns 2027')

    /* a canvas moves where its mover may add canvases, and only by its owner or an admin */
    const deck = (await (await marketer.post('/api/canvases', { name: 'Spring deck', workspaceId })).json()).id
    expect((await mcpCall(sellerKey, 'move_canvas', { canvas_id: deck, folder_id: spring.id })).text).toContain(
      'only the canvas owner',
    )
    expect((await mcpCall(marketerKey, 'move_canvas', { canvas_id: deck, folder_id: boardId })).text).toContain(
      'no folder',
    )
    expect((await mcpCall(marketerKey, 'move_canvas', { canvas_id: deck, folder_id: '' })).isError).toBe(true)
    const filed = await mcpCall(marketerKey, 'move_canvas', { canvas_id: deck, folder_id: spring.id })
    expect(filed.isError, filed.text).toBe(false)
    expect(JSON.parse(filed.text)).toMatchObject({ id: deck, folder_id: spring.id, folder_name: 'Spring launch' })
    const rows = JSON.parse((await mcpCall(marketerKey, 'list_canvases', {})).text) as { id: string }[]
    expect(rows.find((row) => row.id === deck)).toMatchObject({ folder_id: spring.id, folder_name: 'Spring launch' })
    const own = (await (await marketer.post('/api/canvases', { name: 'Private notes' })).json()).id
    expect((await mcpCall(marketerKey, 'move_canvas', { canvas_id: own, folder_id: spring.id })).text).toContain(
      'personal',
    )

    /* a folder goes only once it is empty */
    expect((await mcpCall(adminKey, 'delete_folder', { folder_id: campaigns.id })).text).toContain('not empty')
    expect((await mcpCall(adminKey, 'delete_folder', { folder_id: spring.id })).text).toContain('not empty')
    const out = await mcpCall(marketerKey, 'move_canvas', { canvas_id: deck, folder_id: null })
    expect(out.isError, out.text).toBe(false)
    expect(JSON.parse(out.text)).not.toHaveProperty('folder_id')

    /* moved into a folder someone with it open may not see, they are shown out of its room */
    const open = await closedBy(marketer, deck)
    await open.joined
    const hidden = await mcpCall(adminKey, 'move_canvas', { canvas_id: deck, folder_id: boardId })
    expect(hidden.isError, hidden.text).toBe(false)
    expect(await open.closed).toBe(4403)
    expect((await mcpCall(adminKey, 'move_canvas', { canvas_id: deck, folder_id: null })).isError).toBe(false)
    expect((await mcpCall(marketerKey, 'delete_folder', { folder_id: campaigns.id })).isError).toBe(true)
    expect((await mcpCall(marketerKey, 'delete_folder', { folder_id: spring.id })).isError).toBe(false)
    expect((await mcpCall(adminKey, 'delete_folder', { folder_id: campaigns.id })).isError).toBe(false)
    const left = await mcpCall(marketerKey, 'list_folders', {})
    expect(left.text).not.toContain(campaigns.id)
    expect(left.text).not.toContain(spring.id)

    /* a canvas is deleted by its owner or a workspace admin, and only under its own name */
    expect((await mcpCall(sellerKey, 'delete_canvas', { canvas_id: deck, name: 'Spring deck' })).text).toContain(
      'Nothing was deleted',
    )
    const wrongName = await mcpCall(marketerKey, 'delete_canvas', { canvas_id: deck, name: 'Ebook' })
    expect(wrongName.isError).toBe(true)
    expect(wrongName.text).toContain('is named "Spring deck"')
    expect(await roleOn(marketer, deck)).toBe('edit')
    expect((await mcpCall(marketerKey, 'delete_canvas', { canvas_id: boardCanvas, name: 'Board deck' })).isError).toBe(
      true,
    )
    expect(await roleOn(exec, boardCanvas)).toBe('edit')
    const gone = await mcpCall(marketerKey, 'delete_canvas', { canvas_id: deck, name: 'Spring deck' })
    expect(gone.isError, gone.text).toBe(false)
    expect(await roleOn(marketer, deck)).toBe(404)
    expect(await listed(marketer)).not.toContain(deck)
    const byAdmin = await mcpCall(adminKey, 'delete_canvas', { canvas_id: own, name: 'Private notes' })
    expect(byAdmin.isError).toBe(true)
    expect(await roleOn(marketer, own)).toBe('edit')
  })

  it('approvers only: editors edit but only approvers and admins sign off — REST, room and MCP', async () => {
    await admin.put(ws(`/folders/${marketingId}/grants`), {
      principalType: 'user',
      principalId: ids.approverClient,
      role: 'approve',
    })
    const frame = await (
      await marketer.post(`/api/canvases/${marketingCanvas}/frames`, { name: 'Cover', html: '<h1>Cover</h1>' })
    ).json()
    const approve = (client: Client) =>
      client.put(`/api/frames/${frame.id}/approval`, { status: 'ready_for_dev', expectedUpdatedAt: frame.updatedAt })

    /* editors approve until the workspace says otherwise */
    expect(await joinRoom(marketer, marketingCanvas)).toMatchObject({ role: 'edit', approver: true })
    expect((await owner.patch(ws(), { approvals: 'approvers' })).status).toBe(200)
    expect(await joinRoom(marketer, marketingCanvas)).toMatchObject({ role: 'edit', approver: false })
    expect(await joinRoom(approverClient, marketingCanvas)).toMatchObject({ role: 'edit', approver: true })

    const sectionArgs = { canvas_id: marketingCanvas, agent_name: 'Marketer agent' }
    const created = await mcpCall(marketerKey, 'create_section', {
      ...sectionArgs,
      name: 'Release',
      frame_ids: [frame.id],
    })
    const { section } = JSON.parse(created.text)
    const target = { ...sectionArgs, section_id: section.id, pageId: section.pageId }
    const { expectedVersion } = JSON.parse((await mcpCall(marketerKey, 'get_section_handoff', target)).text)
    const route = `/api/canvases/${marketingCanvas}/pages/${section.pageId}/sections/${section.id}/handoff`
    const update = { status: 'ready_for_dev', expectedVersion }
    expect((await marketer.put(route, update)).status).toBe(403)
    const denied = await mcpCall(marketerKey, 'set_section_handoff', { ...target, ...update })
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('approver')
    expect((await approverClient.put(route, update)).status).toBe(200)
    expect((await approve(marketer)).status).toBe(403)
    const agentTry = await mcpCall(marketerKey, 'set_frame_approval', {
      frame_id: frame.id,
      status: 'ready_for_dev',
      agent_name: 'Marketer agent',
    })
    expect(agentTry.isError).toBe(true)
    expect(agentTry.text).toContain('approver')
    const approved = await mcpCall(approverKey, 'set_frame_approval', {
      frame_id: frame.id,
      status: 'ready_for_dev',
      agent_name: 'Approver agent',
    })
    expect(approved.isError, approved.text).toBe(false)
    /* an admin signs off anywhere: withdraw the approval at the version it is now */
    const now = (await (await admin.get(`/api/canvases/${marketingCanvas}`)).json()) as {
      frames: { id: string; updatedAt: number }[]
    }
    const current = now.frames.find((f) => f.id === frame.id)!
    const withdrawn = await admin.put(`/api/frames/${frame.id}/approval`, {
      status: 'draft',
      expectedUpdatedAt: current.updatedAt,
    })
    expect(withdrawn.status, await withdrawn.clone().text()).toBe(200)
    expect(await joinRoom(admin, marketingCanvas)).toMatchObject({ approver: true })
    await owner.patch(ws(), { approvals: 'editors' })
  })

  it('an invite to one canvas carries its own role', async () => {
    const res = await exec.post(`/api/canvases/${boardCanvas}/members`, { email: 'f-seller@test.dev', role: 'view' })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await roleOn(seller, boardCanvas)).toBe('view')
    expect((await seller.patch(`/api/canvases/${boardCanvas}`, { name: 'x' })).status).toBe(403)
    const members = (await (await exec.get(`/api/canvases/${boardCanvas}/members`)).json()) as {
      userId: string
      role?: string
    }[]
    expect(members.find((m) => m.userId === ids.seller)?.role).toBe('view')
    expect((await exec.patch(`/api/canvases/${boardCanvas}/members/${ids.seller}`, { role: 'comment' })).status).toBe(
      200,
    )
    expect(await roleOn(seller, boardCanvas)).toBe('comment')
    await exec.delete(`/api/canvases/${boardCanvas}/members/${ids.seller}`)
    expect(await roleOn(seller, boardCanvas)).toBe(403)
  })

  it('owner powers end with the folder access that let the owner in', async () => {
    const own = (await (await marketer.post('/api/canvases', { name: 'Flyer', folderId: marketingId })).json()).id
    await marketer.post(`/api/canvases/${own}/members`, { email: 'f-seller@test.dev', role: 'view' })
    expect((await marketer.patch(`/api/canvases/${own}`, { linkAccess: 'edit' })).status).toBe(200)
    /* out of the group, the folder leaves them at view; the edit link still lets them edit */
    await admin.delete(ws(`/groups/${groupId}/members/${ids.marketer}`))
    expect(await roleOn(marketer, own)).toBe('edit')
    expect((await marketer.patch(`/api/canvases/${own}`, { linkAccess: 'none' })).status).toBe(403)
    expect((await marketer.put(`/api/canvases/${own}/publish`, {})).status).toBe(403)
    expect((await marketer.delete(`/api/canvases/${own}/publish`)).status).toBe(403)
    expect((await marketer.delete(`/api/canvases/${own}/members/${ids.seller}`)).status).toBe(403)
    await admin.put(ws(`/groups/${groupId}/members/${ids.marketer}`), {})
    expect((await marketer.patch(`/api/canvases/${own}`, { linkAccess: 'none' })).status).toBe(200)
    /* a workspace admin takes back an invite to anyone's canvas */
    expect((await admin.delete(`/api/canvases/${own}/members/${ids.seller}`)).status).toBe(200)
    const members = (await (await admin.get(`/api/canvases/${own}/members`)).json()) as { userId: string }[]
    expect(members.map((m) => m.userId)).not.toContain(ids.seller)
  })

  it('MCP copies beside the source and only transfers a canvas to a workspace for its owner', async () => {
    const duplicate = await mcpCall(marketerKey, 'duplicate_canvas', { canvas_id: marketingCanvas })
    expect(duplicate.isError, duplicate.text).toBe(false)
    const copy = JSON.parse(duplicate.text)
    expect(copy).toMatchObject({ name: 'Ebook copy', workspace_id: workspaceId, folder_id: marketingId })
    expect(copy.id).not.toBe(marketingCanvas)
    const move = (args: Record<string, unknown>) => mcpCall(marketerKey, 'move_canvas', { canvas_id: copy.id, ...args })
    expect((await move({})).isError).toBe(true)
    expect((await move({ workspace_id: null, folder_id: null })).isError).toBe(true)
    expect((await move({ workspace_id: '' })).isError).toBe(true)
    expect((await move({ workspace_id: 'missing' })).isError).toBe(true)
    expect(JSON.parse((await move({ workspace_id: workspaceId })).text).folder_id).toBe(marketingId)

    const target = (await (await marketer.post('/api/workspaces', { name: 'Studio' })).json()).id
    await marketer.patch(`/api/workspaces/${target}`, { linkSharing: 'off' })
    const adminKey = (await (await admin.post('/api/agent-keys', { name: 'transfer-admin' })).json()).secret
    expect((await mcpCall(adminKey, 'move_canvas', { canvas_id: copy.id, workspace_id: target })).text).toContain(
      'only the canvas owner',
    )
    await marketer.patch(`/api/canvases/${copy.id}`, { linkAccess: 'edit' })
    const outsiderKey = (await (await outsider.post('/api/agent-keys', { name: 'link-editor' })).json()).secret
    expect(await roleOn(outsider, copy.id)).toBe('edit')
    expect((await mcpCall(outsiderKey, 'duplicate_canvas', { canvas_id: copy.id })).isError).toBe(true)
    const moved = await move({ workspace_id: target })
    expect(moved.isError, moved.text).toBe(false)
    expect(JSON.parse(moved.text)).toMatchObject({ workspace_id: target, sharing_closed: true })
    expect(await roleOn(outsider, copy.id)).toBe(403)
    expect(await roleOn(seller, copy.id)).toBe(403)
    const stored = await (await marketer.get(`/api/canvases/${copy.id}`)).json()
    expect(stored.workspaceId).toBe(target)
    expect(stored.folderId).toBeUndefined()
    expect(JSON.parse((await move({ workspace_id: null })).text).workspace_id).toBeNull()
    expect((await move({ workspace_id: workspaceId })).isError).toBe(false)
    expect(await roleOn(seller, copy.id)).toBe('edit')
    await marketer.delete(`/api/canvases/${copy.id}`)
  })

  it('a copy is never seen by more people than its folder lets', async () => {
    await exec.post(`/api/canvases/${boardCanvas}/members`, { email: 'f-seller@test.dev', role: 'edit' })
    /* invited to the one canvas, they cannot add to its folder: the copy is theirs alone */
    const theirs = await seller.post(`/api/canvases/${boardCanvas}/duplicate`)
    const copy = await theirs.json()
    expect(theirs.status, JSON.stringify(copy)).toBe(200)
    expect(copy.workspaceId).toBeUndefined()
    const key = (await (await seller.post('/api/agent-keys', { name: 'copy-agent' })).json()).secret
    const duplicate = () => mcpCall(key, 'duplicate_canvas', { canvas_id: boardCanvas })
    const privateCopy = await duplicate()
    expect(privateCopy.isError, privateCopy.text).toBe(false)
    expect(JSON.parse(privateCopy.text)).not.toHaveProperty('workspace_id')
    /* someone who may add to the folder copies beside it */
    const beside = await (await exec.post(`/api/canvases/${boardCanvas}/duplicate`)).json()
    expect(beside.folderId).toBe(boardId)
    /* and with nowhere private left for it, nothing */
    await owner.patch(ws(), { personalCanvases: 'off' })
    expect((await seller.post(`/api/canvases/${boardCanvas}/duplicate`)).status).toBe(403)
    expect((await duplicate()).isError).toBe(true)
    await owner.patch(ws(), { personalCanvases: 'allowed' })
    await exec.delete(`/api/canvases/${boardCanvas}/members/${ids.seller}`)
  })

  it('with personal canvases off, new canvases land in the workspace — REST and MCP', async () => {
    expect((await owner.patch(ws(), { personalCanvases: 'off' })).status).toBe(200)
    const made = await (await marketer.post('/api/canvases', { name: 'Loose idea' })).json()
    expect(made.workspaceId).toBe(workspaceId)
    const byAgent = await mcpCall(marketerKey, 'create_canvas', { name: 'Agent idea', agent_name: 'Marketer agent' })
    expect(byAgent.isError, byAgent.text).toBe(false)
    expect(JSON.parse(byAgent.text).workspace_id).toBe(workspaceId)
    /* a client that sends '' for the fields it leaves out gets the same */
    const blank = await mcpCall(marketerKey, 'create_canvas', {
      name: 'Blank fields',
      workspace_id: '',
      folder_id: '',
      agent_name: 'Marketer agent',
    })
    expect(blank.isError, blank.text).toBe(false)
    expect(JSON.parse(blank.text).workspace_id).toBe(workspaceId)
    /* and nothing leaves it for a personal space */
    const out = await marketer.put(`/api/canvases/${made.id}/workspace`, { workspaceId: null })
    expect(out.status).toBe(403)
    expect((await mcpCall(marketerKey, 'move_canvas', { canvas_id: made.id, workspace_id: null })).isError).toBe(true)
    /* someone outside the workspace is untouched */
    expect((await (await outsider.post('/api/canvases', { name: 'Mine' })).json()).workspaceId).toBeUndefined()
    await owner.patch(ws(), { personalCanvases: 'allowed' })
  })

  it('a member who leaves loses the canvases they made in a folder, their grants and their groups', async () => {
    const own = (await (await exec.post('/api/canvases', { name: 'Exec notes', folderId: boardId })).json()).id
    expect((await owner.delete(ws(`/members/${ids.exec}`))).status).toBe(200)
    expect(await roleOn(exec, own)).toBe(403)
    expect(await listed(exec)).not.toContain(own)
    /* back in the workspace, they start from nothing */
    await owner.post(ws('/members'), { email: 'f-exec@test.dev' })
    expect(await roleOn(exec, own)).toBe(403)
    const detail = await (await admin.get(ws(`/folders/${boardId}`))).json()
    expect(detail.grants).toEqual([])
  })

  /* well under the 30 s after which every open room is checked anyway */
  it('shows someone out of an open room as soon as its folder is no longer theirs', { timeout: 15_000 }, async () => {
    const folder = (await (await admin.post(ws('/folders'), { name: 'Closing' })).json()).id
    const group = (await (await admin.post(ws('/groups'), { name: 'Passing through' })).json()).id
    const canvas = (await (await admin.post('/api/canvases', { name: 'In it', folderId: folder })).json()).id
    const grant = (principalType: string, principalId: string, role: string | null) =>
      admin.put(ws(`/folders/${folder}/grants`), { principalType, principalId, role })
    const isShownOutBy = async (change: () => Promise<Response>) => {
      const open = await closedBy(marketer, canvas)
      await open.joined
      expect((await change()).status).toBe(200)
      expect(await open.closed).toBe(4403)
    }

    await isShownOutBy(() => admin.patch(ws(`/folders/${folder}`), { access: 'none' }))
    await grant('user', ids.marketer!, 'edit')
    await isShownOutBy(() => grant('user', ids.marketer!, null))
    await grant('group', group, 'edit')
    await admin.put(ws(`/groups/${group}/members/${ids.marketer}`), {})
    await isShownOutBy(() => admin.delete(ws(`/groups/${group}/members/${ids.marketer}`)))
    await admin.put(ws(`/groups/${group}/members/${ids.marketer}`), {})
    await isShownOutBy(() => admin.delete(ws(`/groups/${group}`)))
  })

  it('deleting a group drops what it granted', async () => {
    expect((await admin.delete(ws(`/groups/${groupId}`))).status).toBe(200)
    expect(await roleOn(marketer, marketingCanvas)).toBe('view')
  })
})
