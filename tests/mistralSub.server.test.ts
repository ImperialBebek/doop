import type { RouteAnswer } from '../shared/api'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, freePort, startServer, type Server } from './harness'

/**
 * The Le Chat subscription flow end to end over real HTTP: a mock OIDC issuer
 * (Hydra-shaped) and mock api.mistral.ai stand in for Mistral, the Doop server
 * runs with MISTRAL_OAUTH_* pointed at them, and the test plays the browser —
 * follows the authorize redirect into the server's loopback catcher, then
 * reads the connected account back.
 */

let issuer: HttpServer
let issuerPort: number
const calls: { path: string; auth?: string }[] = []
let server: Server
let alice: Client
let callbackPort: number

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')

beforeAll(async () => {
  issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    calls.push({ path: url.pathname + url.search, auth: req.headers.authorization })
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        authorization_endpoint: `http://127.0.0.1:${issuerPort}/oauth2/auth`,
        token_endpoint: `http://127.0.0.1:${issuerPort}/oauth2/token`,
      })
    }
    if (url.pathname === '/oauth2/auth') {
      const redirect = url.searchParams.get('redirect_uri')!
      const state = url.searchParams.get('state') ?? ''
      res.writeHead(302, { location: `${redirect}?code=mock-code&state=${encodeURIComponent(state)}` })
      return res.end()
    }
    if (url.pathname === '/oauth2/token') {
      const idToken =
        b64url({ alg: 'RS256' }) +
        '.' +
        b64url({ sub: 'mock-user', email: 'lechat@example.test', exp: Math.floor(Date.now() / 1000) + 3600 }) +
        '.sig'
      return json({ access_token: 'mock-at', refresh_token: 'mock-rt', id_token: idToken, expires_in: 3600 })
    }
    if (url.pathname === '/v1/users/me/workspaces')
      return json({ workspaces: [{ id: 'ws-mock', organization_id: 'org-mock' }] })
    if (url.pathname === '/v1/model-catalog')
      return json({
        models: [
          {
            id: 'mistral-large-4-0',
            label: 'Mistral Large 4',
            description: 'Mistral’s flagship',
            publisher: 'mistral',
            recommended: true,
            capabilities: { completion_chat: true, function_calling: true, vision: true },
            parameters: { reasoning: ['low', 'medium', 'high'] },
          },
          {
            id: 'glm-5.3',
            label: 'GLM 5.3',
            publisher: 'Zhipu',
            capabilities: { completion_chat: true, function_calling: true, vision: false },
            parameters: { reasoning: ['none', 'low', 'high'] },
          },
          {
            id: 'text-embed-3',
            label: 'Embedding',
            publisher: 'mistral',
            capabilities: { completion_chat: false, function_calling: false, vision: false },
          },
        ],
      })
    return json({ error: 'not found' }, 404)
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', resolve))
  issuerPort = (issuer.address() as AddressInfo).port
  callbackPort = await freePort()
  server = await startServer({
    ANTHROPIC_API_KEY: '',
    DATABASE_URL: '',
    SMTP_HOST: '',
    MISTRAL_OAUTH_ISSUER: `http://127.0.0.1:${issuerPort}`,
    MISTRAL_OAUTH_CLIENT_ID: 'mock-client',
    MISTRAL_OAUTH_CALLBACK_PORT: String(callbackPort),
    MISTRAL_OAUTH_REDIRECT_URI: `http://127.0.0.1:${callbackPort}/callback`,
    MISTRAL_API_URL: `http://127.0.0.1:${issuerPort}/v1`,
  })
  alice = await new Client(server).signUp('lechat-http@example.test', 'Alice')
}, 60000)

afterAll(async () => {
  await server?.stop()
  issuer?.close()
})

it('connects a Le Chat subscription through the loopback catcher', async () => {
  const view: RouteAnswer<'GET /api/model-account'> = await (await alice.get('/api/model-account')).json()
  expect(view.mistralSubEnabled).toBe(true)
  expect(view.menus['mistral-sub']?.map((m) => m.id)).toContain('mistral-large-4-0')

  const auth = await (await alice.post('/api/model-account/mistral-sub/authorize')).json()
  expect(auth.catching).toBe(true)
  expect(new URL(auth.url).searchParams.get('client_id')).toBe('mock-client')

  /* play the browser: the issuer redirects straight back to the loopback
     catcher, which completes the exchange itself */
  const redirect = await fetch(auth.url, { redirect: 'manual' })
  expect(redirect.status).toBe(302)
  const location = redirect.headers.get('location')!
  expect(location.startsWith(`http://127.0.0.1:${callbackPort}/callback?code=`)).toBe(true)
  const caught = await fetch(location)
  const caughtBody = await caught.text()
  expect(caught.status, caughtBody).toBe(200)
  expect(caughtBody).toContain('Le Chat connected')

  const after: RouteAnswer<'GET /api/model-account'> = await (await alice.get('/api/model-account')).json()
  const account = after.accounts.find((a) => a.kind === 'mistral-sub')
  expect(account).toMatchObject({ enabled: true, model: 'mistral-large-4-0', email: 'lechat@example.test' })
  /* the token exchange hit the mock issuer, and the tenant was discovered */
  expect(calls.some((c) => c.path.startsWith('/oauth2/token'))).toBe(true)
  expect(calls.some((c) => c.path.startsWith('/v1/users/me/workspaces'))).toBe(true)

  /* the menu is the account's live catalog: hosted third-party models in,
     non-chat catalog entries out */
  const menu = after.menus['mistral-sub']?.map((m) => m.id)
  expect(menu).toContain('glm-5.3')
  expect(menu).toContain('mistral-large-4-0')
  expect(menu).not.toContain('text-embed-3')
  expect(calls.some((c) => c.path.startsWith('/v1/model-catalog'))).toBe(true)
  /* the per-kind models route the Settings pane asks for is the live catalog too */
  const catalog: RouteAnswer<'GET /api/model-account/models'> = await (
    await alice.get('/api/model-account/models?kind=mistral-sub')
  ).json()
  expect(catalog.live).toBe(true)
  expect(catalog.models.map((m) => m.id)).toContain('glm-5.3')

  /* the picker holds the account to that catalog, and takes a reasoning effort */
  expect((await alice.patch('/api/model-account/mistral-sub', { model: 'lechat/mistral-large-4' })).status).toBe(400)
  expect((await alice.patch('/api/model-account/mistral-sub', { model: 'glm-5.3' })).status).toBe(200)
  expect((await alice.patch('/api/model-account/mistral-sub', { effort: 'high' })).status).toBe(200)
  expect((await alice.patch('/api/model-account/mistral-sub', { effort: 'bogus' })).status).toBe(400)

  /* the runner offers only what the selected model supports, and an
     unsupported pick is clamped before it is sent (Mistral 400s otherwise) */
  expect((await alice.patch('/api/model-account/mistral-sub', { model: 'mistral-large-4-0' })).status).toBe(200)
  expect((await alice.patch('/api/model-account/mistral-sub', { effort: 'xhigh' })).status).toBe(400)
  const runners: RouteAnswer<'GET /api/agent-runners'> = await (await alice.get('/api/agent-runners')).json()
  const sub = runners.runners.find((r) => r.provider === 'mistral-sub')!
  expect(sub.effort).toBe('high')
  expect(sub.efforts?.map((e) => e.id).sort()).toEqual(['high', 'low', 'medium'])
  expect((await alice.delete('/api/model-account/mistral-sub')).status).toBe(200)
})
