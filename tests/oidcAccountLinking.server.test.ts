import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Drives the real callback leg of an OIDC sign-in against better-auth's
 * actual code (no mocking of doop or better-auth) - only the third-party
 * IdP is faked, which is unavoidable without a real Zitadel/Okta/etc to
 * point at. The fake IdP signs its ID tokens (RS256) and publishes a
 * jwks_uri, matching what a spec-compliant OIDC discovery document always
 * includes - so this exercises the same shape of token a real IdP produces,
 * rather than the unsigned `alg: none` case that better-auth's own
 * decodeJwt-based getUserInfo (see node_modules/better-auth/dist/plugins/
 * generic-oauth/routes.mjs) currently accepts either way.
 *
 * This exists to prove server/accounts/auth.ts's linkVerifiedProviderEmail: better-auth's
 * own account-linking gate requires the LOCAL user to already be
 * emailVerified before it will link an incoming OAuth sign-in to them, which
 * an SMTP-less instance (the default in this test harness, and a supported
 * self-host mode) can never satisfy on its own. Without the fix, the second
 * test below fails with an "account_not_linked" redirect.
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
const KID = 'test-key-1'

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function fakeIdToken(claims: Record<string, unknown>, key: KeyObject): string {
  const headerAndPayload = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }))}.${base64url(JSON.stringify(claims))}`
  const signature = cryptoSign('RSA-SHA256', Buffer.from(headerAndPayload), key)
  return `${headerAndPayload}.${base64url(signature)}`
}

function startFakeIdp(codeToClaims: Map<string, Record<string, unknown>>): Promise<HttpServer> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const port = (server.address() as AddressInfo).port
      if (url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: `http://localhost:${port}`,
            authorization_endpoint: `http://localhost:${port}/authorize`,
            token_endpoint: `http://localhost:${port}/token`,
            jwks_uri: `http://localhost:${port}/jwks`,
          }),
        )
        return
      }
      if (url.pathname === '/jwks') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, use: 'sig', alg: 'RS256' }] }))
        return
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk) => (body += chunk))
        req.on('end', () => {
          const code = new URLSearchParams(body).get('code') ?? ''
          const now = Math.floor(Date.now() / 1000)
          /* what every OIDC provider puts in an ID token, and better-auth 1.7 checks */
          const claims = {
            iss: `http://localhost:${port}`,
            aud: 'test-client',
            iat: now,
            exp: now + 300,
            ...codeToClaims.get(code),
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: 'fake-access-token',
              token_type: 'Bearer',
              expires_in: 3600,
              id_token: fakeIdToken(claims, privateKey),
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, () => resolve(server))
  })
}

/* code -> the ID token claims the fake IdP hands back for it, set by each
   test right before it drives the flow */
const codeToClaims = new Map<string, Record<string, unknown>>()
let idp: HttpServer
let server: Server

let restricted: Server
/* SMTP "configured" (nothing listens on the port, so every send fails fast)
   with REQUIRE_EMAIL_VERIFICATION at its default: a password account cannot
   sign in until its address is verified — the production shape */
let verifying: Server

beforeAll(async () => {
  idp = await startFakeIdp(codeToClaims)
  const idpPort = (idp.address() as AddressInfo).port
  const oidcEnv = {
    OIDC_ISSUER: `http://localhost:${idpPort}`,
    OIDC_CLIENT_ID: 'test-client',
    OIDC_CLIENT_SECRET: 'test-secret',
  }
  ;[server, restricted, verifying] = await Promise.all([
    startServer(oidcEnv),
    startServer({ ...oidcEnv, SIGNUP_EMAIL_DOMAINS: 'jointhetroops.com' }),
    startServer({ ...oidcEnv, SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', REQUIRE_EMAIL_VERIFICATION: 'true' }),
  ])
}, 70_000)

afterAll(async () => {
  idp?.close()
  await server?.stop()
  await restricted?.stop()
  await verifying?.stop()
})

/** The callback path identity providers were given under better-auth 1.6, which Doop still
 *  sends them and still answers on. */
const CALLBACK_PATH = '/api/auth/oauth2/callback/oidc'

async function driveSsoCallback(client: Client, code: string, start = '/api/auth/sign-in/social'): Promise<Response> {
  const body =
    start === '/api/auth/sign-in/social'
      ? { provider: 'oidc', callbackURL: '/', errorCallbackURL: '/auth' }
      : { providerId: 'oidc', callbackURL: '/', errorCallbackURL: '/auth' }
  const initiate = await (await client.post(start, body)).json()
  const authorize = new URL(initiate.url).searchParams
  expect(new URL(authorize.get('redirect_uri') ?? '').pathname).toBe(CALLBACK_PATH)
  /* the provider echoes the request's nonce in the ID token */
  codeToClaims.set(code, { ...codeToClaims.get(code), nonce: authorize.get('nonce') })
  return client.get(`${CALLBACK_PATH}?code=${code}&state=${authorize.get('state')}`)
}

describe('OIDC account linking against a real (faked-IdP) callback', () => {
  it('links to an existing password account, even though it was never SMTP-verified, when the IdP marks the email verified', async () => {
    const client = new Client(server)
    await client.signUp('carol@test.dev', 'Carol')
    const before = await (await client.get('/api/me')).json()

    const code = 'code-carol'
    codeToClaims.set(code, { sub: 'oidc-sub-carol', email: 'carol@test.dev', email_verified: true, name: 'Carol' })
    const callback = await driveSsoCallback(client, code)

    expect(callback.status).toBe(302)
    const location = new URL(callback.headers.get('location') ?? '', 'http://x')
    expect(location.searchParams.get('error')).toBeNull() // not an account_not_linked (or any other) error redirect

    const after = await (await client.get('/api/me')).json()
    expect(after.id).toBe(before.id) // same account, not a second one
    expect(after.email).toBe('carol@test.dev')
  })

  it('still starts SSO for a sign-in page loaded before the upgrade, which asks the 1.6 way', async () => {
    const client = new Client(server)
    codeToClaims.set('code-old-tab', { sub: 'oidc-sub-old-tab', email: 'old-tab@test.dev', email_verified: true })
    const callback = await driveSsoCallback(client, 'code-old-tab', '/api/auth/sign-in/oauth2')
    expect(callback.status).toBe(302)
    expect(new URL(callback.headers.get('location') ?? '', 'http://x').searchParams.get('error')).toBeNull()
    expect((await (await client.get('/api/me')).json()).email).toBe('old-tab@test.dev')
  })

  it('keeps a password set before verification working when verification was never required', async () => {
    /* the migration case this linking exists for: an SMTP-less instance,
       where the password account was always a working login for its owner */
    const client = new Client(server)
    await client.signUp('erin@test.dev', 'Erin')
    codeToClaims.set('code-erin', { sub: 'oidc-sub-erin', email: 'erin@test.dev', email_verified: true, name: 'Erin' })
    expect((await driveSsoCallback(client, 'code-erin')).status).toBe(302)

    const password = new Client(server)
    const signIn = await password.post('/api/auth/sign-in/email', { email: 'erin@test.dev', password: 'password12345' })
    expect(signIn.status).toBe(200)
  })

  it('drops a password nobody could use yet when the IdP, not that password, verifies the address', async () => {
    /* pre-account takeover: a stranger signs up with the victim's email and
       a password of their choosing, which verification keeps unusable — then
       the real owner's SSO sign-in links to that row and must not turn the
       stranger's password into a working login */
    const squatter = new Client(verifying)
    await squatter.signUp('victim@test.dev', 'Victim')
    const blocked = await squatter.post('/api/auth/sign-in/email', {
      email: 'victim@test.dev',
      password: 'password12345',
    })
    expect(blocked.status).not.toBe(200) // unverified, as required

    const owner = new Client(verifying)
    codeToClaims.set('code-victim', {
      sub: 'oidc-sub-victim',
      email: 'victim@test.dev',
      email_verified: true,
      name: 'V',
    })
    const callback = await driveSsoCallback(owner, 'code-victim')
    expect(callback.status).toBe(302)
    expect(new URL(callback.headers.get('location') ?? '', 'http://x').searchParams.get('error')).toBeNull()
    const me = await (await owner.get('/api/me')).json()
    expect(me.email).toBe('victim@test.dev')

    const retry = await squatter.post('/api/auth/sign-in/email', {
      email: 'victim@test.dev',
      password: 'password12345',
    })
    expect(retry.status).not.toBe(200)
    expect((await squatter.get('/api/me')).status).not.toBe(200)
  })

  it('creates a new account via SSO when no local account exists for the email', async () => {
    const client = new Client(server)
    const code = 'code-dave'
    codeToClaims.set(code, { sub: 'oidc-sub-dave', email: 'dave@test.dev', email_verified: true, name: 'Dave' })

    const callback = await driveSsoCallback(client, code)

    expect(callback.status).toBe(302)
    const location = new URL(callback.headers.get('location') ?? '', 'http://x')
    expect(location.searchParams.get('error')).toBeNull()

    const me = await (await client.get('/api/me')).json()
    expect(me.email).toBe('dave@test.dev')
  })

  it("keeps an SSO-only account's email the provider's: it has no password to change it with", async () => {
    /* server/accounts/emailChange.ts: a change takes the account's password, and the
       address of an account without one is whatever its provider asserts */
    const client = new Client(server)
    codeToClaims.set('code-gwen', { sub: 'oidc-sub-gwen', email: 'gwen@test.dev', email_verified: true, name: 'Gwen' })
    expect((await driveSsoCallback(client, 'code-gwen')).status).toBe(302)

    const res = await client.post('/api/auth/change-email', { newEmail: 'gwen@elsewhere.test', password: 'anything' })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('PASSWORD_REQUIRED')
    expect((await (await client.get('/api/me')).json()).email).toBe('gwen@test.dev')
  })
})

describe('SIGNUP_EMAIL_DOMAINS on the OAuth path', () => {
  it('bounces a provider sign-up from an unlisted domain back to /auth with the message, creating no account', async () => {
    const client = new Client(restricted)
    const code = 'code-erin'
    codeToClaims.set(code, { sub: 'oidc-sub-erin', email: 'erin@example.com', email_verified: true, name: 'Erin' })

    const callback = await driveSsoCallback(client, code)

    expect(callback.status).toBe(302)
    const location = new URL(callback.headers.get('location') ?? '', 'http://x')
    expect(location.pathname).toBe('/auth')
    /* better-auth relays the hook's code and message; AuthPage.tsx shows the description */
    expect(location.searchParams.get('error')).toBe('SIGNUP_RESTRICTED')
    expect(location.searchParams.get('error_description')).toMatch(/^Sign up is restricted to @jointhetroops\.com/)

    const exists = await client.post('/api/account-exists', { email: 'erin@example.com' })
    expect(await exists.json()).toEqual({ exists: false })
  })

  it('still admits a listed domain', async () => {
    const client = new Client(restricted)
    const code = 'code-frank'
    codeToClaims.set(code, {
      sub: 'oidc-sub-frank',
      email: 'frank@jointhetroops.com',
      email_verified: true,
      name: 'Frank',
    })

    const callback = await driveSsoCallback(client, code)

    expect(callback.status).toBe(302)
    expect(new URL(callback.headers.get('location') ?? '', 'http://x').searchParams.get('error')).toBeNull()
    expect((await (await client.get('/api/me')).json()).email).toBe('frank@jointhetroops.com')
  })
})
