import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { Client, startServer, type Server } from './harness.ts'

/* The doop CLI's browser sign-in (server/accounts/routes/cliConnect.ts) against the real server: the signed-in
   approval, and the one-time trade of the code and its verifier for an agent key. */

let server: Server
let owner: Client

const STATE = 'fedcba9876543210fedcba9876543210'
const VERIFIER = 'a-secret-only-the-cli-that-started-the-sign-in-holds'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REQUEST = { state: STATE, challenge: CHALLENGE, name: 'test machine' }

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(server.base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function approve(request: Record<string, unknown>): Promise<{ url?: string; code?: string }> {
  const res = await owner.post('/api/cli/connect', request)
  expect(res.status).toBe(200)
  return (await res.json()) as { url?: string; code?: string }
}

beforeAll(async () => {
  server = await startServer()
  owner = await new Client(server).signUp('cli-connect@test.dev', 'CLI Person')
}, 70_000)

afterAll(() => server?.stop())

describe('cli connect', () => {
  it('needs a session to approve, and a request the CLI could have made', async () => {
    expect((await post('/api/cli/connect', REQUEST)).status).toBe(401)
    expect((await owner.post('/api/cli/connect', { ...REQUEST, challenge: 'nope' })).status).toBe(400)
    expect((await owner.post('/api/cli/connect', { ...REQUEST, port: 80 })).status).toBe(400)
  })

  it('sends a listening CLI the code on its loopback address', async () => {
    const { url, code } = await approve({ ...REQUEST, port: 41234 })
    expect(code).toBeUndefined()
    const target = new URL(url!)
    expect(target.origin).toBe('http://127.0.0.1:41234')
    expect(target.searchParams.get('state')).toBe(STATE)
    expect(target.searchParams.get('code')).toBeTruthy()
  })

  it('trades the code and the verifier, once, for an agent key that works', async () => {
    const { code } = await approve(REQUEST)
    const exchanged = await post('/cli/exchange', { code, verifier: VERIFIER })
    expect(exchanged.status).toBe(200)
    const { key, user } = (await exchanged.json()) as { key: string; user: { name: string; email: string } }
    expect(key).toMatch(/^dpk_/)
    expect(user).toEqual({ name: 'CLI Person', email: 'cli-connect@test.dev' })

    /* the key is an ordinary agent key, named after the machine */
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { name: string }[]
    expect(listed.map((entry) => entry.name)).toContain('doop CLI on test machine')
    const mcp = await post(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_profile', arguments: {} } },
      { Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
    )
    expect(await mcp.text()).toContain('CLI Person')

    expect((await post('/cli/exchange', { code, verifier: VERIFIER })).status).toBe(400)
  })

  it('gives nothing to a caller without the verifier, and uses the code up', async () => {
    const before = ((await (await owner.get('/api/agent-keys')).json()) as unknown[]).length
    const { code } = await approve(REQUEST)
    expect((await post('/cli/exchange', { code, verifier: 'x'.repeat(43) })).status).toBe(400)
    expect((await post('/cli/exchange', { code })).status).toBe(400)
    /* the right verifier is too late: the wrong one spent the code */
    expect((await post('/cli/exchange', { code, verifier: VERIFIER })).status).toBe(400)
    expect(((await (await owner.get('/api/agent-keys')).json()) as unknown[]).length).toBe(before)
  })
})

/* `doop login --device` (RFC 8628): the CLI starts a sign-in with no credential, the person
   types its user code on the page and approves, and the CLI's poll is answered with a key. */
describe('cli device sign-in', () => {
  interface Grant {
    device_code: string
    user_code: string
    expires_in: number
    interval: number
  }

  async function start(name = 'build box'): Promise<Grant> {
    const res = await post('/cli/device/code', { name })
    expect(res.status).toBe(200)
    return (await res.json()) as Grant
  }

  async function poll(grant: Grant): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await post('/cli/device/token', { device_code: grant.device_code })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  it('hands out a secret device code and a short code to type', async () => {
    const grant = await start()
    expect(grant.device_code.length).toBeGreaterThanOrEqual(32)
    expect(grant.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
    expect(grant.expires_in).toBe(600)
    expect(grant.interval).toBe(5)
  })

  it('answers pending until approved, slow_down to a CLI that polls too fast, then a key, once', async () => {
    const grant = await start()
    expect(await poll(grant)).toMatchObject({ status: 400, body: { error: 'authorization_pending' } })
    expect(await poll(grant)).toMatchObject({ status: 400, body: { error: 'slow_down' } })

    /* only a signed-in person can look a code up or approve it */
    expect((await post('/api/cli/device/approve', { user_code: grant.user_code })).status).toBe(401)
    /* the page names the machine before anything is approved; the code is read however it was typed */
    const checked = await owner.post('/api/cli/device/check', { user_code: grant.user_code.toLowerCase() })
    expect(await checked.json()).toEqual({ name: 'build box' })
    expect((await owner.post('/api/cli/device/approve', { user_code: grant.user_code })).status).toBe(204)
    /* an approved code is no longer waiting: it cannot be approved or cancelled again */
    expect((await owner.post('/api/cli/device/deny', { user_code: grant.user_code })).status).toBe(404)

    const { status, body } = await poll(grant)
    expect(status).toBe(200)
    expect(body.key).toMatch(/^dpk_/)
    expect(body.user).toEqual({ name: 'CLI Person', email: 'cli-connect@test.dev' })
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { name: string }[]
    expect(listed.map((entry) => entry.name)).toContain('doop CLI on build box')

    expect(await poll(grant)).toMatchObject({ status: 400, body: { error: 'expired_token' } })
  })

  it('tells the CLI when the person cancels, and gives a made-up device code nothing', async () => {
    const before = ((await (await owner.get('/api/agent-keys')).json()) as unknown[]).length
    const grant = await start()
    expect((await owner.post('/api/cli/device/deny', { user_code: grant.user_code })).status).toBe(204)
    expect(await poll(grant)).toMatchObject({ status: 400, body: { error: 'access_denied' } })
    expect(await poll(grant)).toMatchObject({ status: 400, body: { error: 'expired_token' } })
    expect(await poll({ ...grant, device_code: 'made-up' })).toMatchObject({ body: { error: 'expired_token' } })
    expect(((await (await owner.get('/api/agent-keys')).json()) as unknown[]).length).toBe(before)
  })

  it('stops someone who keeps typing codes that match nothing, however many accounts they use', async () => {
    const guesser = await new Client(server).signUp('cli-guesser@test.dev', 'Guesser')
    const grant = await start()
    const statuses: number[] = []
    for (let tries = 0; tries < 11; tries++)
      statuses.push((await guesser.post('/api/cli/device/check', { user_code: 'BBBB-BBBB' })).status)
    expect(statuses.slice(0, 5)).toEqual([404, 404, 404, 404, 404])
    expect(statuses.at(-1)).toBe(429)
    /* past the limit even the right code is refused for a while, and misses are counted per
       client address too: another account from the same address (here, every request: the test
       server reads a request without a forwarded address as localhost) gets no more */
    expect((await guesser.post('/api/cli/device/check', { user_code: grant.user_code })).status).toBe(429)
    expect((await owner.post('/api/cli/device/check', { user_code: grant.user_code })).status).toBe(429)
  })

  it('lets one address start only a few sign-ins, so nobody can flood out the waiting ones', async () => {
    const statuses: number[] = []
    for (let tries = 0; tries < 11; tries++) statuses.push((await post('/cli/device/code', { name: 'x' })).status)
    expect(statuses[0]).toBe(200)
    expect(statuses.at(-1)).toBe(429)
  })

  it('counts starts by the client address the proxy reports, so one busy address blocks nobody else', async () => {
    const from = (address: string) => post('/cli/device/code', { name: 'x' }, { 'x-forwarded-for': address })
    const statuses: number[] = []
    for (let tries = 0; tries < 11; tries++) statuses.push((await from('203.0.113.7')).status)
    expect(statuses.at(-1)).toBe(429)
    expect((await from('198.51.100.9')).status).toBe(200)
  })
})
