import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, sharedServer, type Server } from './harness.ts'

const COOKIE = 'better-auth.session_token'
const WEEK_S = 7 * 24 * 60 * 60

let server: Server
let owner: Client
let canvasId: string

beforeAll(async () => {
  server = await sharedServer()
  owner = new Client(server)
  await owner.signUp('session-renewal@test.dev', 'Owner')
  canvasId = (await (await owner.post('/api/canvases', { name: 'Shared' })).json()).id
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
}, 70_000)

afterAll(() => server?.stop())

const OWN = `user_id = (select id from "user" where email = 'session-renewal@test.dev')`

const daysLeft = async () => {
  const [row] = await server.sql(
    `select extract(epoch from (expires_at - now()::timestamp)) / 86400 as days from "session" where ${OWN}`,
  )
  return Math.round(Number(row?.days))
}

const sessionCookie = (res: Response) => res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${COOKIE}=`))

/** What the room answers a join with: the role it gave, or the code it closed with. */
function join(asks: { signedIn?: boolean }, headers: Record<string, string> = {}): Promise<string | number> {
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers })
  return new Promise((resolve, reject) => {
    ws.on('error', reject)
    ws.on('close', resolve)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'tab', name: 'Owner', kind: 'user', ...asks })),
    )
    ws.on('message', (raw) => {
      const message = JSON.parse(socketText(raw)) as { type: string; canvas: { role: string } }
      if (message.type !== 'init') return
      resolve(message.canvas.role)
      ws.close()
    })
  })
}

describe('a session due for renewal', () => {
  beforeEach(async () => {
    await server.sql(`update "session" set expires_at = expires_at - interval '2 days' where ${OWN}`)
    expect(await daysLeft()).toBe(5)
  })

  it('is renewed by an API request, which hands the browser the new cookie', async () => {
    const res = await owner.get('/api/canvases')
    expect(res.status).toBe(200)
    expect(sessionCookie(res)).toContain(`Max-Age=${WEEK_S}`)
    expect(await daysLeft()).toBe(7)
    expect(sessionCookie(await owner.get('/api/canvases'))).toBeUndefined()
  })

  it('is left for the next request by the room, which cannot send a cookie', async () => {
    expect(await join({ signedIn: true }, { Cookie: owner.header() })).toBe('edit')
    expect(await daysLeft()).toBe(5)
    expect(sessionCookie(await owner.get('/api/canvases'))).toBeDefined()
  })
})

it('refuses a signed-in page without a session on a link-shared canvas, which a guest may watch', async () => {
  expect(await join({ signedIn: true })).toBe(4401)
  expect(await join({ signedIn: false })).toBe('view')
  expect(await join({})).toBe('view')
})
