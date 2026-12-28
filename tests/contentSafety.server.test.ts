import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import type { SafetyReport } from '../shared/contentSafety.ts'

let server: Server
let owner: Client
let peer: Client
let outsider: Client
let admin: Client
let canvasId: string
let pageId: string
let peerId: string
let ownerId: string
const android = (client: Client, path: string, body: unknown) =>
  client.req(path, { method: 'POST', headers: { 'X-Doop-Client': 'android' }, body: JSON.stringify(body) })
const comment = (client: Client, text: string) =>
  client.post(`/api/canvases/${canvasId}/comments`, { pageId, x: 1, y: 2, text })

beforeAll(async () => {
  server = await startServer({ ADMIN_EMAILS: 'reviewer@test.dev', RESIDENT_TASK_LIMIT: '2' })
  owner = await new Client(server).signUp('designer@test.dev', 'Designer')
  peer = await new Client(server).signUp('member@test.dev', 'Member')
  outsider = await new Client(server).signUp('outside@test.dev', 'Outside')
  admin = await new Client(server).signUp('reviewer@test.dev', 'Reviewer')
  peerId = (await (await peer.get('/api/me')).json()).id
  ownerId = (await (await owner.get('/api/me')).json()).id
  const c = await (await owner.post('/api/canvases', { name: 'Review' })).json()
  canvasId = c.id
  pageId = c.pages[0].id
  expect((await owner.post(`/api/canvases/${canvasId}/members`, { email: 'member@test.dev' })).ok).toBe(true)
}, 70000)
afterAll(() => server?.stop())

describe('Android collaboration safety', () => {
  it('requires an authenticated, current acceptance per account before contributing', async () => {
    expect((await new Client(server).get('/api/safety')).status).toBe(401)
    const initial = await (await owner.get('/api/safety')).json()
    expect(initial).toMatchObject({ termsAccepted: false, termsVersion: '1', blockedUsers: [] })
    expect((await android(owner, '/api/canvases', { name: 'Unaccepted' })).status).toBe(403)
    expect((await owner.post('/api/safety/terms', { version: '0' })).status).toBe(409)
    for (let i = 0; i < 2; i++)
      expect(await (await owner.post('/api/safety/terms', { version: '1' })).json()).toMatchObject({
        termsAccepted: true,
      })
    expect((await android(owner, '/api/canvases', { name: 'Accepted' })).ok).toBe(true)
    expect((await (await peer.get('/api/safety')).json()).termsAccepted).toBe(false)
  })
  it('validates the target against the actual canvas and sends each kind of report only to admins', async () => {
    const c = await (await comment(peer, 'Review this')).json()
    const f = await (
      await owner.post(`/api/canvases/${canvasId}/frames`, {
        name: 'Frame',
        pageId,
        width: 300,
        height: 400,
        html: '<p>Frame</p>',
      })
    ).json()
    const task = await (await owner.post(`/api/canvases/${canvasId}/cards`, { title: 'Design a page' })).json()
    const report = {
      canvasId,
      kind: 'user',
      targetId: peerId,
      reason: 'Harassment',
      details: 'Repeated unwanted contact',
    }
    expect((await outsider.post('/api/safety/reports', report)).status).toBe(404)
    expect((await owner.post('/api/safety/reports', { ...report, targetId: ownerId })).status).toBe(400)
    expect((await owner.post('/api/safety/reports', { ...report, kind: 'comment', targetId: 'not-here' })).status).toBe(
      404,
    )
    expect((await owner.post('/api/safety/reports', { ...report, details: 'x'.repeat(1001) })).status).toBe(400)
    for (const [kind, targetId] of [
      ['user', peerId],
      ['comment', c.id],
      ['frame', f.id],
      ['task', task.id],
    ]) {
      const result = await owner.post('/api/safety/reports', { ...report, kind, targetId })
      expect(result.ok, kind).toBe(true)
    }
    const path = '/api/admin/safety-reports'
    expect((await owner.get(path)).status).toBe(404)
    const list: SafetyReport[] = await (await admin.get(path)).json()
    expect(list).toHaveLength(4)
    const first = list.find((r) => r.kind === 'comment')!
    expect(first).toMatchObject({ canvasId, reason: report.reason, details: report.details, subjectId: peerId })
    expect((await peer.post(path + '/' + first.id + '/resolve')).status).toBe(404)
    expect((await admin.post(path + '/' + first.id + '/resolve')).ok).toBe(true)
    expect(await (await admin.get(path)).json()).toHaveLength(3)
    expect((await admin.get('/api/canvases/' + canvasId)).status).toBeGreaterThanOrEqual(400)
  })
  it('links a reported reply to its thread without changing which item was reported', async () => {
    const root = await (await comment(owner, 'Thread')).json()
    const reply = await (await peer.post(`/api/comments/${root.id}/replies`, { text: 'Reply' })).json()
    const report = { canvasId, kind: 'comment', targetId: reply.id, reason: 'Spam' }
    expect((await owner.post('/api/safety/reports', report)).status).toBe(201)
    const pending: SafetyReport[] = await (await admin.get('/api/admin/safety-reports')).json()
    expect(pending.find((r) => r.targetId === reply.id)).toMatchObject({ threadId: root.id, subjectId: peerId })
  })

  it('prevents blocked mentions and replies while keeping the document usable and supports unblock', async () => {
    const root = await (await comment(owner, 'Original thread')).json()
    const block = { canvasId, userId: peerId }
    expect((await outsider.post('/api/safety/blocks', block)).status).toBe(404)
    expect((await peer.post('/api/safety/blocks', block)).status).toBe(400)
    for (let i = 0; i < 2; i++) expect((await owner.post('/api/safety/blocks', block)).ok).toBe(true)
    expect((await (await owner.get('/api/safety')).json()).blockedUsers).toEqual([{ id: peerId, name: 'Member' }])
    expect((await comment(peer, '@Designer Hello')).status).toBe(403)
    expect((await peer.post(`/api/comments/${root.id}/replies`, { text: 'Hello' })).status).toBe(403)
    const plain = await (await comment(peer, 'Non-directed feedback')).json()
    const edited = await peer.patch(`/api/comments/${plain.id}`, { text: '@Designer Hello' })
    expect(edited.status).toBe(409)
    expect(await edited.json()).toMatchObject({ error: 'mentions_changed' })
    const invite = { email: 'designer@test.dev' }
    const board = await (await peer.post('/api/canvases', { name: 'Another board' })).json()
    const team = await (await peer.post('/api/workspaces', { name: 'Another team' })).json()
    const paths = [`/api/canvases/${board.id}/members`, `/api/workspaces/${team.id}/members`]
    for (const path of paths) expect((await peer.post(path, invite)).status, path).toBe(403)
    expect((await owner.delete('/api/safety/blocks/' + peerId)).ok).toBe(true)
    for (const path of paths) expect((await peer.post(path, invite)).ok, path).toBe(true)
    expect((await comment(peer, '@Designer Allowed again')).ok).toBe(true)
    expect((await peer.post(`/api/comments/${root.id}/replies`, { text: 'Hello again' })).ok).toBe(true)
  })

  it('blocks known human replies without attributing legacy replies to an operator', async () => {
    const board = await (await peer.post('/api/canvases', { name: 'Older thread' })).json()
    await server.sql(`insert into comments
      (id, canvas_id, page_id, x, y, snippet, from_name, from_user_id, text, at, parent_id, author_kind)
      values
      ('root', '${board.id}', '${board.pages[0].id}', 0, 0, '', 'Member', '${peerId}', 'Start', 1, null, null),
      ('old', '${board.id}', '${board.pages[0].id}', 0, 0, '', 'Agent', '${ownerId}', 'Old', 2, 'root', null),
      ('human', '${board.id}', '${board.pages[0].id}', 0, 0, '', 'Designer', '${ownerId}', 'New', 3, 'root', 'user')`)
    expect((await owner.post('/api/safety/blocks', { canvasId, userId: peerId })).ok).toBe(true)
    try {
      expect((await peer.post('/api/comments/human/replies', { text: 'Hello' })).status).toBe(403)
      expect((await peer.post('/api/comments/old/replies', { text: 'Hello' })).ok).toBe(true)
    } finally {
      await owner.delete('/api/safety/blocks/' + peerId)
    }
  })

  it('deletes outgoing reports and clears the subject on incoming reports when an account is deleted', async () => {
    const author = await new Client(server).signUp('departing@test.dev', 'Departing')
    const authorId = (await (await author.get('/api/me')).json()).id
    expect((await owner.post(`/api/canvases/${canvasId}/members`, { email: 'departing@test.dev' })).ok).toBe(true)
    const message = await (await comment(author, 'A shared comment')).json()
    const report = { canvasId, reason: 'Harassment' }
    const path = '/api/safety/reports'
    const account = await (await owner.post(path, { ...report, kind: 'user', targetId: authorId })).json()
    const thread = await (await owner.post(path, { ...report, kind: 'comment', targetId: message.id })).json()
    const outgoing = await (await author.post(path, { ...report, kind: 'user', targetId: ownerId })).json()
    expect(outgoing.id).toEqual(expect.any(String))
    expect((await author.post('/api/auth/delete-user', { password: 'password12345' })).ok).toBe(true)
    const queue = '/api/admin/safety-reports'
    const pending: SafetyReport[] = await (await admin.get(queue)).json()
    expect(pending.find((r) => r.id === thread.id)).toMatchObject({ targetId: message.id, subjectId: null })
    expect(pending.find((r) => r.id === account.id)).toMatchObject({ targetId: null, subjectId: null })
    expect(pending.some((r) => r.id === outgoing.id)).toBe(false)
    expect(await server.sql("select id from safety_reports where kind = 'user' and target_id is not null")).toEqual([])
  })

  it('accepts a still-visible older comment and its author only on their canvas', async () => {
    const board = await (await owner.post('/api/canvases', { name: 'Busy' })).json()
    const base = `/api/canvases/${board.id}`
    const message = { pageId: board.pages[0].id, x: 1, y: 1, text: 'Comment' }
    const visitor = (await (await outsider.get('/api/me')).json()).id
    await owner.post(base + '/members', { email: 'outside@test.dev' })
    const oldest = await (await outsider.post(base + '/comments', message)).json()
    expect((await owner.delete(base + '/members/' + visitor)).ok).toBe(true)
    for (let i = 0; i < 100; i++) expect((await owner.post(base + '/comments', message)).ok).toBe(true)

    const report = { canvasId: board.id, kind: 'comment', targetId: oldest.id, reason: 'Spam' }
    const path = '/api/safety/reports'
    expect((await owner.post(path, { ...report, canvasId })).status).toBe(404)
    expect((await owner.post(path, report)).status).toBe(201)
    const pending: SafetyReport[] = await (await admin.get('/api/admin/safety-reports')).json()
    expect(pending.find((r) => r.targetId === oldest.id)?.subjectId).toBe(visitor)
    expect((await owner.post('/api/safety/blocks', { canvasId, userId: visitor })).status).toBe(404)
    expect((await owner.post('/api/safety/blocks', { canvasId: board.id, userId: visitor })).ok).toBe(true)
  })

  it('checks older tasks against the reported canvas even when missing from memory', async () => {
    const other = await (await owner.post('/api/canvases', { name: 'Elsewhere' })).json()
    await server.sql(`insert into tasks (id, canvas_id, agent_name, color, status, started_at, ended_at)
      values ('past-task', '${canvasId}', 'Agent', '#000', 'Finished', 1, 2)`)
    const report = { kind: 'task', targetId: 'past-task', reason: 'Spam' }
    const path = '/api/safety/reports'
    expect((await owner.post(path, { ...report, canvasId: other.id })).status).toBe(404)
    expect((await owner.post(path, { ...report, canvasId })).status).toBe(201)
  })

  it('enforces the hourly cap across concurrent submissions and pages past the first 50 reports', async () => {
    const report = { canvasId, reason: 'Spam', kind: 'user', targetId: ownerId }
    const responses = await Promise.all(Array.from({ length: 32 }, () => peer.post('/api/safety/reports', report)))
    expect(responses.filter((r) => r.status === 201)).toHaveLength(30)
    expect(responses.filter((r) => r.status === 429)).toHaveLength(2)

    const another = await new Client(server).signUp('another@test.dev', 'Another')
    await owner.post(`/api/canvases/${canvasId}/members`, { email: 'another@test.dev' })
    for (let i = 0; i < 21; i++) expect((await another.post('/api/safety/reports', report)).status).toBe(201)
    const path = '/api/admin/safety-reports'
    const first: SafetyReport[] = await (await admin.get(path)).json()
    expect(first).toHaveLength(50)
    const last = first[49]!
    const next: SafetyReport[] = await (await admin.get(`${path}?after=${last.createdAt}.${last.id}`)).json()
    expect(next.length).toBeGreaterThan(0)
    expect(next.some((row) => first.some((item) => item.id === row.id))).toBe(false)
    expect((await admin.get(path + '?after=bad')).status).toBe(400)
  })
})
