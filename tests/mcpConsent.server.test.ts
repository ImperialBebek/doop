import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, sharedServer, type Server } from './harness.ts'
import { authorizeResumePath, SIGN_IN_PATH } from '../shared/signInPath.ts'

/* Registration is open to anyone, so a stranger could register a client
   pointing at their own server, send a Doop user the authorize link and trade
   the code (with their own PKCE verifier) for an agent token to that
   person's account. Every client must be approved once, by the person, for
   the scopes it asks, before it gets a code without the consent page. The
   OAuth provider (@better-auth/oauth-provider) does this itself; these tests
   hold it to it, through the paths agents have stored (/api/auth/mcp/*). */

let server: Server

beforeAll(async () => {
  server = await sharedServer()
}, 70_000)

afterAll(() => server?.stop())

const ATTACKER_CALLBACK = 'https://attacker.example/cb'

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function register(redirectUri = ATTACKER_CALLBACK, name = 'Claude Code'): Promise<string> {
  const res = await new Client(server).post('/api/auth/mcp/register', {
    client_name: name,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { client_id: string }).client_id
}

function authorizePath(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: ATTACKER_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    ...extra,
  })
  return `/api/auth/mcp/authorize?${query}`
}

/** Where the browser is sent when it opens the authorize link. */
async function authorize(person: Client, path: string): Promise<URL> {
  const res = await person.navigate(path)
  expect(res.status).toBe(302)
  return new URL(res.location ?? '', server.base)
}

async function exchange(clientId: string, code: string, verifier: string) {
  return fetch(`${server.base}/api/auth/mcp/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: ATTACKER_CALLBACK,
      code_verifier: verifier,
    }),
  })
}

/** The consent page's request: its own query string, signed by the server. */
function oauthQuery(consentPage: URL): string {
  return consentPage.search.slice(1)
}

async function approve(person: Client, consentPage: URL) {
  const res = await person.post('/api/mcp-consent', { accept: true, oauth_query: oauthQuery(consentPage) })
  expect(res.status).toBe(200)
  return new URL(((await res.json()) as { redirectURI: string }).redirectURI)
}

describe('MCP authorize consent', () => {
  it('sends a signed-in person to the consent page for a client they never approved', async () => {
    const victim = await new Client(server).signUp('consent-victim@test.dev', 'Victim')
    const clientId = await register()

    const location = await authorize(victim, authorizePath(clientId, pkce().challenge))
    expect(location.origin).toBe(server.base)
    expect(location.pathname).toBe('/oauth/consent')
    expect(location.searchParams.get('client_id')).toBe(clientId)
    /* nothing on the way to the page is an authorization code */
    expect(location.searchParams.has('code')).toBe(false)

    const named = await victim.get(`/api/mcp-consent?oauth_query=${encodeURIComponent(oauthQuery(location))}`)
    expect(await named.json()).toEqual({ name: 'Claude Code' })
  })

  it('issues a code once approved, keeps the state, and asks no more for the same client and scopes', async () => {
    const person = await new Client(server).signUp('consent-once@test.dev', 'Once')
    const clientId = await register()
    const first = pkce()

    const consent = await authorize(person, authorizePath(clientId, first.challenge))
    expect(consent.pathname).toBe('/oauth/consent')
    const callback = await approve(person, consent)
    expect(callback.origin + callback.pathname).toBe(ATTACKER_CALLBACK)
    expect(callback.searchParams.get('state')).toBe('st-1')
    const token = await exchange(clientId, callback.searchParams.get('code')!, first.verifier)
    expect(token.status).toBe(200)

    /* a reconnect of the approved client goes straight back with a code */
    const second = pkce()
    const direct = await authorize(person, authorizePath(clientId, second.challenge))
    expect(direct.origin + direct.pathname).toBe(ATTACKER_CALLBACK)
    expect(direct.searchParams.get('state')).toBe('st-1')
    expect((await exchange(clientId, direct.searchParams.get('code')!, second.verifier)).status).toBe(200)

    /* a client that asks for the page still gets it */
    const asked = await authorize(person, authorizePath(clientId, pkce().challenge, { prompt: 'consent' }))
    expect(asked.pathname).toBe('/oauth/consent')
  })

  it('answers a denial with access_denied and no code', async () => {
    const person = await new Client(server).signUp('consent-deny@test.dev', 'Deny')
    const clientId = await register()
    const consent = await authorize(person, authorizePath(clientId, pkce().challenge))

    const res = await person.post('/api/mcp-consent', { accept: false, oauth_query: oauthQuery(consent) })
    expect(res.status).toBe(200)
    const callback = new URL(((await res.json()) as { redirectURI: string }).redirectURI)
    expect(callback.searchParams.get('error')).toBe('access_denied')
    expect(callback.searchParams.has('code')).toBe(false)

    /* and it approved nothing: the next request asks again */
    expect((await authorize(person, authorizePath(clientId, pkce().challenge))).pathname).toBe('/oauth/consent')
  })

  it('asks again when the client wants scopes beyond what was approved', async () => {
    const person = await new Client(server).signUp('consent-scopes@test.dev', 'Scopes')
    const clientId = await register()
    const consent = await authorize(person, authorizePath(clientId, pkce().challenge, { scope: 'openid' }))
    await approve(person, consent)

    const wider = await authorize(person, authorizePath(clientId, pkce().challenge, { scope: 'openid offline_access' }))
    expect(wider.pathname).toBe('/oauth/consent')
    const same = await authorize(person, authorizePath(clientId, pkce().challenge, { scope: 'openid' }))
    expect(same.origin).not.toBe(server.base)
  })

  it("does not count another person's approval", async () => {
    const alice = await new Client(server).signUp('consent-alice@test.dev', 'Alice')
    const bob = await new Client(server).signUp('consent-bob@test.dev', 'Bob')
    const clientId = await register()
    await approve(alice, await authorize(alice, authorizePath(clientId, pkce().challenge)))

    expect((await authorize(bob, authorizePath(clientId, pkce().challenge))).pathname).toBe('/oauth/consent')
  })

  it('approves only for the account that answers, never for the one the page was opened by', async () => {
    const owner = await new Client(server).signUp('consent-owner@test.dev', 'Owner')
    const intruder = await new Client(server).signUp('consent-intruder@test.dev', 'Intruder')
    const clientId = await register()
    const { verifier, challenge } = pkce()
    const consent = await authorize(owner, authorizePath(clientId, challenge))

    /* someone else answering the owner's page approves the client for their own account */
    const callback = await approve(intruder, consent)
    const token = await exchange(clientId, callback.searchParams.get('code')!, verifier)
    const { access_token } = (await token.json()) as { access_token: string }
    const who = await fetch(`${server.base}/api/auth/mcp/userinfo`, {
      headers: { Authorization: `Bearer ${access_token}` },
    })
    expect(((await who.json()) as { email: string }).email).toBe('consent-intruder@test.dev')

    /* the owner approved nothing */
    expect((await authorize(owner, authorizePath(clientId, pkce().challenge))).pathname).toBe('/oauth/consent')
  })

  it('refuses a consent whose request was not signed by this server, or was changed since', async () => {
    const person = await new Client(server).signUp('consent-forged@test.dev', 'Forged')
    const clientId = await register()
    const other = await register('https://other.example/cb', 'Other')
    const consent = await authorize(person, authorizePath(clientId, pkce().challenge))

    const swapped = new URLSearchParams(oauthQuery(consent))
    swapped.set('client_id', other)
    for (const forged of [swapped.toString(), `client_id=${clientId}&response_type=code`, '']) {
      const query = encodeURIComponent(forged)
      expect((await person.get(`/api/mcp-consent?oauth_query=${query}`)).status).toBe(404)
      expect((await person.post('/api/mcp-consent', { accept: true, oauth_query: forged })).status).toBe(404)
    }
    /* no cache keeps any answer, one that refuses the body either */
    const undecided = await person.post('/api/mcp-consent', { oauth_query: oauthQuery(consent) })
    expect([undecided.status, undecided.headers.get('Cache-Control')]).toEqual([400, 'no-store'])
    /* signed out, there is nobody to approve for */
    const anonymous = await new Client(server).post('/api/mcp-consent', {
      accept: true,
      oauth_query: oauthQuery(consent),
    })
    expect(anonymous.status).toBe(401)
  })

  it('sends someone who signs in partway through an authorize to the consent page, not the client', async () => {
    await new Client(server).signUp('consent-later@test.dev', 'Later')
    const clientId = await register()
    const browser = new Client(server)

    /* signed out: the browser lands on the sign-in page with the request, signed, as its query */
    const signInPage = await authorize(browser, authorizePath(clientId, pkce().challenge))
    expect(signInPage.pathname).toBe(SIGN_IN_PATH)

    /* the page's auth client sends that query along with the sign-in (oauthProviderClient),
       and the server answers with where the request goes next */
    const signIn = await browser.post('/api/auth/sign-in/email', {
      email: 'consent-later@test.dev',
      password: 'password12345',
      oauth_query: signInPage.search.slice(1),
    })
    expect(signIn.status).toBe(200)
    const finished = (await signIn.json()) as { redirect: boolean; url: string }
    expect(finished.redirect).toBe(true)
    const consent = new URL(finished.url, server.base)
    expect(consent.origin).toBe(server.base)
    expect(consent.pathname).toBe('/oauth/consent')
    expect(finished.url).not.toMatch(/[?&]code=/)

    /* and the sign-in page's own resume (a provider sign-in's callbackURL) asks too */
    const resumed = await authorize(browser, authorizeResumePath(signInPage.search))
    expect(resumed.pathname).toBe('/oauth/consent')

    const callback = await approve(browser, consent)
    expect(callback.origin + callback.pathname).toBe(ATTACKER_CALLBACK)
  })
})
