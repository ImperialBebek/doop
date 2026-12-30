import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const saved = vi.hoisted(() => [] as { kind: string; userId: string }[])
vi.mock('../server/db/index.ts', () => ({
  db: {
    insert: () => ({
      values: (row: { kind: string; userId: string }) => {
        saved.push(row)
        return { onConflictDoUpdate: () => Promise.resolve() }
      },
    }),
  },
}))

const servers = new Set<http.Server>()
const { listen: listenOn } = http.Server.prototype
vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
  this: http.Server,
  ...args: Parameters<typeof listenOn>
) {
  servers.add(this)
  return listenOn.apply(this, args)
})

const listen = (port: number) =>
  new Promise<http.Server>((resolve) => {
    const server = http.createServer().listen(port, '127.0.0.1', () => resolve(server))
  })
const close = (server: http.Server) => new Promise((resolve) => server.close(resolve))

async function freePort() {
  const server = await listen(0)
  const { port } = server.address() as AddressInfo
  await close(server)
  return port
}

/* The ports are read when the module loads. */
const chatgptPort = await freePort()
const mistralPort = await freePort()
process.env.CHATGPT_OAUTH_CALLBACK_PORT = String(chatgptPort)
process.env.MISTRAL_OAUTH_CALLBACK_PORT = String(mistralPort)
process.env.MISTRAL_OAUTH_CLIENT_ID = 'mistral-test-client'
const modelAccounts = await import('../server/models/modelAccounts.ts')

const claims = Buffer.from(
  JSON.stringify({ email: 'a@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } }),
).toString('base64url')
const tokens = { access_token: 'access', refresh_token: 'refresh', id_token: `h.${claims}.s`, expires_in: 3600 }

let refusal: string | null = null
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
  const url = String(input)
  if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
  if (url.includes('/workspaces')) return Response.json({ workspaces: [{ id: 'ws', organization_id: 'org' }] })
  if (url.endsWith('/token'))
    return refusal ? Response.json({ error: refusal }, { status: 400 }) : Response.json(tokens)
  return new Response('not found', { status: 404 })
})
afterAll(() => {
  for (const server of servers) server.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  refusal = null
  saved.length = 0
})

describe.each([
  {
    name: 'ChatGPT',
    provider: 'OpenAI',
    kind: 'chatgpt',
    port: chatgptPort,
    begin: modelAccounts.beginChatgptAuth,
    start: modelAccounts.startCallbackCatcher,
  },
  {
    name: 'Le Chat',
    provider: 'Mistral',
    kind: 'mistral-sub',
    port: mistralPort,
    begin: modelAccounts.beginMistralSubAuth,
    start: modelAccounts.startMistralCallbackCatcher,
  },
])('the $name sign-in’s callback on this machine', ({ name, provider, kind, port, begin, start }) => {
  const visit = async (query: Record<string, string>) => {
    const res = await fetch(`http://127.0.0.1:${port}/callback?${new URLSearchParams(query)}`, {
      headers: { connection: 'close' },
    })
    return { status: res.status, body: await res.text() }
  }

  it('leaves the port to whoever holds it', async () => {
    const other = await listen(port)
    expect(await start()).toBe(false)
    await close(other)
  })

  it('shows what the provider refused as text, not markup', async () => {
    expect(await start()).toBe(true)
    const { status, body } = await visit({ error: 'access_denied', error_description: '<b>no</b>' })
    expect(status).toBe(400)
    expect(body).toContain('Connection refused')
    expect(body).toContain(`${provider} reported: &lt;b&gt;no&lt;/b&gt;`)
  })

  it('answers a visit without a sign-in, or with one it does not know', async () => {
    expect(await start()).toBe(true)
    expect(await visit({})).toMatchObject({
      status: 400,
      body: expect.stringContaining(`the ${name} sign-in redirect`),
    })
    expect(await visit({ code: 'c', state: 'unknown' })).toMatchObject({
      status: 400,
      body: expect.stringContaining('That sign-in expired'),
    })
  })

  it('says why a sign-in failed, and stays for the next one, which it finishes before it closes', async () => {
    expect(await start()).toBe(true)
    refusal = 'invalid_grant'
    const failed = await visit({ code: 'c', state: (await begin('alice')).state })
    expect(failed).toMatchObject({ status: 400, body: expect.stringContaining('invalid_grant') })
    expect(saved).toEqual([])

    refusal = null
    const done = await visit({ code: 'c', state: (await begin('alice')).state })
    expect(done).toMatchObject({ status: 200, body: expect.stringContaining(`${name} connected`) })
    expect(saved).toEqual([expect.objectContaining({ userId: 'alice', kind })])
    await expect(visit({})).rejects.toThrow()
    expect(await start()).toBe(true)
  })
})
