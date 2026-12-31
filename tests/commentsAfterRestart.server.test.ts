import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Client, startServer, type Server } from './harness'
import { until } from './support/until'
import type { ElementComment } from '../shared/types.ts'

/* What a restart does to comments: they are read from Postgres as before, whether their canvas is open or not. */

const PASSWORD = 'password12345'

describe('comments after a restart', () => {
  let server: Server
  let owner: Client
  let canvasId: string
  let note: ElementComment
  let request: ElementComment

  beforeAll(async () => {
    const first = await startServer()
    owner = await new Client(first).signUp('owner@comments.test', 'Owner')
    const canvas = (await (await owner.post('/api/canvases', { name: 'Pins' })).json()) as {
      id: string
      pages: { id: string }[]
    }
    canvasId = canvas.id
    const pageId = canvas.pages[0]!.id
    const post = async (text: string) =>
      (await (
        await owner.post(`/api/canvases/${canvasId}/comments`, { pageId, x: 1, y: 2, text })
      ).json()) as ElementComment
    note = await post('A note')
    request = await post('An old request')
    /* an agent was answering it when the process stopped */
    await first.settleWrites()
    await first.sql(`update comments set for_agent = true, claimed_by = 'Doop' where id = '${request.id}'`)
    await first.stop({ keepData: true })
    server = await startServer({}, first.dataDir)
    owner = new Client(server)
    const signIn = { email: 'owner@comments.test', password: PASSWORD }
    expect((await owner.post('/api/auth/sign-in/email', signIn)).status).toBe(200)
  }, 120_000)

  afterAll(() => server?.stop())

  it('fails a request an agent had claimed', async () => {
    const [row] = await server.sql(`select failed_at, failure_reason from comments where id = '${request.id}'`)
    expect(row?.failed_at).not.toBeNull()
    expect(row?.failure_reason).toContain('stopped before finishing')
  })

  it('resolves a comment named by id alone, its canvas closed', async () => {
    const res = await owner.post(`/api/comments/${note.id}/resolve`, {})
    expect(res.status).toBe(200)
    expect(((await res.json()) as ElementComment).resolvedAt).toBeTypeOf('number')
    expect((await owner.post('/api/comments/nope/resolve', {})).status).toBe(404)
  })

  it('sends the comments with the room’s first state', async () => {
    const messages: { type: string; comments?: ElementComment[] }[] = []
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'pins', name: 'o', kind: 'user' })))
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data)) as (typeof messages)[number]))
    ws.on('error', () => {})
    const init = await until(() => messages.find((message) => message.type === 'init'))
    expect(init.comments?.map((c) => c.id).sort()).toEqual([note.id, request.id].sort())
    expect(init.comments?.find((c) => c.id === note.id)?.resolvedAt).toBeTypeOf('number')
    expect(init.comments?.find((c) => c.id === request.id)?.failedAt).toBeTypeOf('number')
    ws.close()
  })
})
