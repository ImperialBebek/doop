import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, sharedServer, type Server } from './harness.ts'

/* Agents store what they learned when they first connected: the authorize, token and
   registration addresses of better-auth 1.6's MCP plugin (/api/auth/mcp/*), and how that
   endpoint let them ask (JSON, a `resource`, a secret in either place). better-auth 1.7 serves
   the provider under /api/auth/oauth2/* and is stricter; server/accounts/mcpOAuth.ts keeps the old
   addresses and request shapes answering. The SSO callback's old address is covered in
   oidcAccountLinking.server.test.ts, against a provider. */

let server: Server

beforeAll(async () => {
  server = await sharedServer()
}, 70_000)

afterAll(() => server?.stop())

const CALLBACK = 'http://127.0.0.1:9/cb'

interface Registration {
  client_id: string
  client_secret?: string
  token_endpoint_auth_method: string
}

async function register(at: string, body: Record<string, unknown>): Promise<Registration> {
  const res = await new Client(server).post(at, body)
  expect(res.status).toBe(201)
  return (await res.json()) as Registration
}

/** Authorize as `person` and approve, through `prefix` (the old or the new provider path). */
async function authorizationCode(person: Client, prefix: string, query: Record<string, string>): Promise<string> {
  const authorize = await person.navigate(`${prefix}/authorize?${new URLSearchParams(query)}`)
  expect(authorize.status).toBe(302)
  let callback = new URL(authorize.location ?? '', server.base)
  if (callback.pathname === '/oauth/consent') {
    const res = await person.post('/api/mcp-consent', { accept: true, oauth_query: callback.search.slice(1) })
    callback = new URL(((await res.json()) as { redirectURI: string }).redirectURI)
  }
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  return code!
}

function mcpPing(accessToken: string) {
  return fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
}

describe.each([
  ['the paths better-auth 1.6 served', '/api/auth/mcp'],
  ['the paths discovery names now', '/api/auth/oauth2'],
])('connecting an agent through %s', (_name, prefix) => {
  it('registers, authorizes, trades the code as JSON with a resource, and refreshes', async () => {
    const person = await new Client(server).signUp(`alias-${prefix.split('/').pop()}@test.dev`, 'Alias')
    /* a scope of the client's own and an implicit response type, which 1.6 stored nothing of */
    const client = await register(`${prefix}/register`, {
      client_name: 'Old Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code', 'token'],
      scope: 'openid mcp offline_access',
    })
    const verifier = randomBytes(32).toString('base64url')
    const code = await authorizationCode(person, prefix, {
      client_id: client.client_id,
      response_type: 'code',
      redirect_uri: CALLBACK,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope: 'openid offline_access',
      state: 'st',
      resource: `${server.base}/mcp`,
    })

    const exchanged = await fetch(`${server.base}${prefix}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        /* 1.6 ignored a secret from a public client; some send an empty one */
        client_secret: '',
        redirect_uri: CALLBACK,
        code_verifier: verifier,
        resource: `${server.base}/mcp`,
      }),
    })
    expect(exchanged.status).toBe(200)
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string; token_type: string }
    expect(tokens.token_type).toBe('Bearer')
    /* opaque, so disconnecting in Settings ends it at once */
    expect(tokens.access_token.split('.')).toHaveLength(1)
    expect((await mcpPing(tokens.access_token)).status).toBe(200)

    const who = await fetch(`${server.base}${prefix}/userinfo`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    })
    expect(who.status).toBe(200)

    const refreshed = await fetch(`${server.base}${prefix}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
        resource: `${server.base}/mcp`,
      }),
    })
    expect(refreshed.status).toBe(200)
    const next = (await refreshed.json()) as { access_token: string }
    expect((await mcpPing(next.access_token)).status).toBe(200)
  })

  it("takes a confidential client's secret in the header or in the body, whichever it registered", async () => {
    const person = await new Client(server).signUp(`alias-secret-${prefix.split('/').pop()}@test.dev`, 'Secret')
    for (const method of ['client_secret_basic', 'client_secret_post']) {
      const client = await register(`${prefix}/register`, {
        client_name: `Web Agent ${method}`,
        redirect_uris: ['https://agent.example/cb'],
        token_endpoint_auth_method: method,
      })
      expect(client.client_secret).toBeTruthy()
      for (const sendIn of ['header', 'body']) {
        const verifier = randomBytes(32).toString('base64url')
        const code = await authorizationCode(person, prefix, {
          client_id: client.client_id,
          response_type: 'code',
          redirect_uri: 'https://agent.example/cb',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          scope: 'openid',
        })
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://agent.example/cb',
          code_verifier: verifier,
        })
        const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
        if (sendIn === 'header')
          headers.Authorization = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`
        else {
          form.set('client_id', client.client_id)
          form.set('client_secret', client.client_secret!)
        }
        const res = await fetch(`${server.base}${prefix}/token`, { method: 'POST', headers, body: form })
        expect(res.status, `${method} registered, secret in the ${sendIn}`).toBe(200)
      }
    }
  })
})

describe('what the provider answers beside the flow', () => {
  it('refuses a token request it cannot read', async () => {
    const res = await fetch(`${server.base}/api/auth/mcp/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request')
  })

  it('serves the signing keys at the old address and the new', async () => {
    for (const path of ['/api/auth/mcp/jwks', '/api/auth/jwks']) {
      const res = await fetch(server.base + path)
      expect(res.status).toBe(200)
      expect(Array.isArray(((await res.json()) as { keys: unknown[] }).keys)).toBe(true)
    }
  })

  it('names endpoints in its discovery documents that answer', async () => {
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const res = await fetch(server.base + path)
      expect(res.status).toBe(200)
      const doc = (await res.json()) as Record<string, string | string[]>
      expect(doc.issuer).toBe(server.base)
      expect(doc.code_challenge_methods_supported).toContain('S256')
      expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
      expect(doc.scopes_supported).toEqual(['openid', 'profile', 'email', 'offline_access'])
      const endpoints = {
        authorization_endpoint: 'GET',
        jwks_uri: 'GET',
        token_endpoint: 'POST',
        registration_endpoint: 'POST',
        introspection_endpoint: 'POST',
        revocation_endpoint: 'POST',
      }
      for (const [name, method] of Object.entries(endpoints)) {
        const endpoint = new URL(doc[name] as string)
        expect(endpoint.origin).toBe(server.base)
        /* 404 is "no such auth route"; anything else is the provider answering */
        expect((await fetch(endpoint, { method, redirect: 'manual' })).status, name).not.toBe(404)
      }
      /* and names no endpoint besides those and userinfo: the provider's end-session endpoint is closed */
      const named = Object.keys(doc).filter((key) => key.endsWith('_endpoint') || key.endsWith('_uri'))
      expect(named.sort()).toEqual([...Object.keys(endpoints), 'userinfo_endpoint'].sort())
    }
  })

  it('keeps the parts of the provider Doop has no use for closed', async () => {
    const person = await new Client(server).signUp('alias-closed@test.dev', 'Closed')
    for (const path of [
      '/api/auth/token',
      '/api/auth/oauth2/get-clients',
      '/api/auth/oauth2/get-consents',
      '/api/auth/oauth2/end-session',
      '/api/auth/admin/oauth2/create-client',
    ]) {
      expect((await person.get(path)).status, path).toBe(404)
      expect((await person.post(path, {})).status, path).toBe(404)
    }
  })
})
