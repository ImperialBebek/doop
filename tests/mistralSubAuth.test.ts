import { expectText } from './support/expectText.ts'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

/* The OAuth client id is read at module load, so set it before importing the
   server module; the discovery doc pins the issuer's endpoints. */
process.env.MISTRAL_OAUTH_CLIENT_ID = 'mistral-test-client'
process.env.MISTRAL_OAUTH_ISSUER = 'https://auth.test'

const saved = vi.hoisted(() => [] as unknown[])
const writes = vi.hoisted(() => [] as unknown[])
const storedRow = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('../server/db/index.ts', () => ({
  db: {
    insert: () => ({
      values: (row: unknown) => {
        saved.push(row)
        storedRow.current = row
        return { onConflictDoUpdate: () => Promise.resolve() }
      },
    }),
    update: () => ({
      set: (values: unknown) => {
        writes.push(values)
        return {
          where: () => {
            storedRow.current = { ...(storedRow.current as object), ...(values as object) }
            return Object.assign(Promise.resolve(), { returning: async () => [{ userId: 'alice' }] })
          },
        }
      },
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const rows = storedRow.current
            ? [
                {
                  ...storedRow.current,
                  ...(fields?.sealedRefreshToken ? { sealedRefreshToken: 'sealed-refresh-token' } : {}),
                },
              ]
            : []
          return Object.assign(Promise.resolve(rows), { orderBy: () => Promise.resolve(rows) })
        },
      }),
    }),
  },
}))

let modelAccounts: typeof import('../server/models/modelAccounts.ts')
beforeAll(async () => {
  modelAccounts = await import('../server/models/modelAccounts.ts')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  saved.length = 0
  writes.length = 0
  storedRow.current = null
})

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const idToken = (claims: object) => `${b64url({ alg: 'RS256' })}.${b64url(claims)}.sig`

function mockFetchSequence(responses: { match: RegExp; body: unknown; status?: number }[]) {
  const fetch = vi.fn(async (input: unknown, _init?: RequestInit) => {
    const url = String(input)
    for (const { match, body, status = 200 } of responses) {
      if (match.test(url)) return new Response(JSON.stringify(body), { status })
    }
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const discovery = {
  authorization_endpoint: 'https://auth.test/oauth2/auth',
  token_endpoint: 'https://auth.test/oauth2/token',
}

it('builds the OIDC authorize URL with PKCE and the api.mistral.ai audience', async () => {
  mockFetchSequence([{ match: /openid-configuration/, body: discovery }])
  const { url } = await modelAccounts.beginMistralSubAuth('alice')
  const parsed = new URL(url)
  expect(parsed.origin + parsed.pathname).toBe('https://auth.test/oauth2/auth')
  expect(parsed.searchParams.get('client_id')).toBe('mistral-test-client')
  expect(parsed.searchParams.get('audience')).toBe('https://api.mistral.ai')
  expect(parsed.searchParams.get('code_challenge_method')).toBe('S256')
  expect(parsed.searchParams.get('scope')).toContain('offline_access')
  expect(parsed.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:8766/callback')
})

it('exchanges the code, discovers the tenant, and stores the id token as the bearer', async () => {
  const token = idToken({ sub: 'user-1', email: 'a@example.test', exp: 2_000_000_000 })
  mockFetchSequence([
    { match: /openid-configuration/, body: discovery },
    { match: /oauth2\/token/, body: { access_token: 'at', refresh_token: 'rt', id_token: token, expires_in: 3600 } },
    {
      match: /api\.mistral\.ai\/v1\/users\/me\/workspaces/,
      body: { workspaces: [{ id: 'ws-1', organization_id: 'org-1' }] },
    },
  ])
  const { state } = await modelAccounts.beginMistralSubAuth('alice')
  await modelAccounts.completeMistralSubAuth('alice', `http://127.0.0.1:8766/callback?code=abc&state=${state}`)
  expect(saved).toHaveLength(1)
  const row = saved[0] as Record<string, unknown>
  expect(row).toMatchObject({
    kind: 'mistral-sub',
    accountId: 'org-1',
    plan: 'ws-1',
    accessToken: token,
    refreshToken: 'rt',
    email: 'a@example.test',
    enabled: true,
  })
  expect(row.expiresAt).toBe(2_000_000_000_000)
})

it('refuses a code whose state belongs to another user', async () => {
  mockFetchSequence([{ match: /openid-configuration/, body: discovery }])
  const { state } = await modelAccounts.beginMistralSubAuth('alice')
  await expect(
    modelAccounts.completeMistralSubAuth('mallory', `http://127.0.0.1:8766/callback?code=abc&state=${state}`),
  ).rejects.toThrow(/expired/)
})

it('refreshes a mistral-sub account by its refresh token and stores the new id token', async () => {
  const fresh = idToken({ sub: 'user-1', exp: 3_000_000_000 })
  const fetch = mockFetchSequence([
    { match: /openid-configuration/, body: discovery },
    { match: /oauth2\/token/, body: { id_token: fresh, refresh_token: 'rt-2', expires_in: 3600 } },
  ])
  const account = {
    userId: 'alice',
    kind: 'mistral-sub' as const,
    accessToken: 'old-id-token',
    refreshToken: 'rt-1',
    expiresAt: 0,
    accountId: 'org-1',
    plan: 'ws-1',
    enabled: true,
    connectedAt: 1,
  }
  storedRow.current = account
  const live = await modelAccounts.withFreshToken(account)
  expect(live.accessToken).toBe(fresh)
  expect(live.refreshToken).toBe('rt-2')
  const tokenCall = fetch.mock.calls.find(([url]) => String(url).includes('oauth2/token')) as
    | [string, RequestInit]
    | undefined
  expect(expectText(tokenCall?.[1].body)).toContain('grant_type=refresh_token')
  expect(writes[0]).toMatchObject({ accessToken: fresh, refreshToken: 'rt-2' })
})

it('never re-uses a rotated refresh token when calls race or arrive with a stale snapshot', async () => {
  const fresh = idToken({ sub: 'user-1', exp: 3_000_000_000 })
  const fetch = mockFetchSequence([
    { match: /openid-configuration/, body: discovery },
    { match: /oauth2\/token/, body: { id_token: fresh, refresh_token: 'rt-2', expires_in: 3600 } },
  ])
  const stale = {
    userId: 'alice',
    kind: 'mistral-sub' as const,
    accessToken: 'old-id-token',
    refreshToken: 'rt-1',
    expiresAt: 0,
    accountId: 'org-1',
    plan: 'ws-1',
    enabled: true,
    connectedAt: 1,
  }
  const tokenCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes('oauth2/token')).length

  /* two runs start together on the same expired snapshot: one refresh only */
  storedRow.current = stale
  const [a, b] = await Promise.all([modelAccounts.withFreshToken(stale), modelAccounts.withFreshToken(stale)])
  expect(a.refreshToken).toBe('rt-2')
  expect(b.refreshToken).toBe('rt-2')
  expect(tokenCalls()).toBe(1)

  /* the row now holds the rotated token; a later caller still holding the old
     snapshot must re-read the row, not send rt-1 again — re-use detection at
     the issuer would revoke the whole grant */
  storedRow.current = { ...stale, accessToken: fresh, refreshToken: 'rt-2', expiresAt: 3_000_000_000_000 }
  const c = await modelAccounts.withFreshToken(stale)
  expect(c.refreshToken).toBe('rt-2')
  expect(c.accessToken).toBe(fresh)
  expect(tokenCalls()).toBe(1)
})

it('builds a Le Chat menu from the account’s /model-catalog, cached, with the curated roster as fallback', async () => {
  const account = {
    userId: 'bob',
    kind: 'mistral-sub' as const,
    accessToken: 'id-tok',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'org-9',
    plan: 'ws-9',
    enabled: true,
    connectedAt: 1,
  }
  const catalog = {
    models: [
      {
        id: 'mistral-large-4-0',
        label: 'Mistral Large 4',
        capabilities: { completion_chat: true, function_calling: true, vision: true },
      },
      {
        id: 'glm-5.3',
        label: 'GLM 5.3',
        publisher: 'Zhipu',
        capabilities: { completion_chat: true, function_calling: true },
      },
      { id: 'ocr-1', label: 'OCR', capabilities: { completion_chat: false, function_calling: false } },
    ],
  }
  const fetch = mockFetchSequence([{ match: /model-catalog/, body: catalog }])
  storedRow.current = account
  const menu = await modelAccounts.lechatMenu(account)
  expect(menu.map((m) => m.id)).toEqual(['mistral-large-4-0', 'glm-5.3'])
  expect(menu[1]).toMatchObject({ vision: false, blurb: 'Zhipu model hosted on Mistral' })
  const calls = () => fetch.mock.calls.filter(([url]) => String(url).includes('model-catalog')).length
  expect(calls()).toBe(1)
  /* cached: a second call does not fetch again */
  expect((await modelAccounts.lechatMenu(account)).map((m) => m.id)).toEqual(['mistral-large-4-0', 'glm-5.3'])
  expect(calls()).toBe(1)
  /* the picker policy accepts catalog ids once the menu is cached */
  expect(modelAccounts.accountWithPick(account, { provider: 'mistral-sub', model: 'glm-5.3' }).model).toBe('glm-5.3')
  expect(modelAccounts.accountModelFor({ ...account, model: 'retired-model' })).toBe('retired-model')

  /* a failed catalog falls back to the curated roster */
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('boom', { status: 500 })),
  )
  const fallback = await modelAccounts.lechatMenu({ ...account, userId: 'carol' })
  expect(fallback.map((m) => m.id)).toEqual(['mistral-large-4-0', 'mistral-vibe-cli-latest'])
})

it('clamps a Le Chat reasoning effort to what the model’s catalog entry supports', async () => {
  const account = {
    userId: 'dave',
    kind: 'mistral-sub' as const,
    accessToken: 'id-tok',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'org-9',
    plan: 'ws-9',
    enabled: true,
    connectedAt: 1,
    model: 'mistral-large-4-0',
  }
  mockFetchSequence([
    {
      match: /model-catalog/,
      body: {
        models: [
          {
            id: 'mistral-large-4-0',
            label: 'Mistral Large 4',
            capabilities: { completion_chat: true, function_calling: true, vision: true },
            parameters: { reasoning: ['low', 'medium', 'high'] },
          },
        ],
      },
    },
  ])
  storedRow.current = account
  await modelAccounts.lechatMenu(account)
  /* xhigh is not supported by this model: the strongest supported level goes out */
  expect(modelAccounts.lechatEffortFor({ ...account, effort: 'xhigh' })).toBe('high')
  expect(modelAccounts.lechatEffortFor({ ...account, effort: 'low' })).toBe('low')
  /* without catalog knowledge, only the universally safe levels pass through */
  expect(modelAccounts.lechatEffortFor({ ...account, userId: 'erin', effort: 'xhigh' })).toBe('high')
  expect(modelAccounts.lechatEffortFor({ ...account, userId: 'erin', effort: 'medium' })).toBe('medium')
})

it('reports a revoked refresh token as a reconnect, not the issuer text', async () => {
  mockFetchSequence([
    { match: /openid-configuration/, body: discovery },
    {
      match: /oauth2\/token/,
      status: 400,
      body: { error: 'invalid_grant', error_description: 'refresh token re-use detected' },
    },
  ])
  const account = {
    userId: 'alice',
    kind: 'mistral-sub' as const,
    accessToken: 'old-id-token',
    refreshToken: 'rt-dead',
    expiresAt: 0,
    accountId: 'org-1',
    plan: 'ws-1',
    enabled: true,
    connectedAt: 1,
  }
  storedRow.current = account
  await expect(modelAccounts.withFreshToken(account)).rejects.toThrow(/Reconnect your Le Chat account/)
  expect(writes).toContainEqual(expect.objectContaining({ accessToken: null, refreshToken: null, expiresAt: null }))
  expect(modelAccounts.statusOf((await modelAccounts.getAccount('alice', 'mistral-sub'))!)).toHaveProperty(
    'signedOut',
    true,
  )
})

it('keeps accepted model ids after catalog expiry and a cold start', async () => {
  const account = {
    userId: 'expiry',
    kind: 'mistral-sub' as const,
    model: 'hosted-model',
    accessToken: 'id',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'org',
    plan: 'ws',
    connectedAt: 1,
    enabled: true,
  }
  expect(modelAccounts.accountModelFor(account)).toBe('hosted-model')
  storedRow.current = account
  mockFetchSequence([
    {
      match: /model-catalog/,
      body: {
        models: [
          {
            id: 'hosted-model',
            label: 'Hosted',
            capabilities: { completion_chat: true, function_calling: true },
          },
        ],
      },
    },
  ])
  await modelAccounts.lechatMenu(account)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
  expect(modelAccounts.accountModelFor(account)).toBe('hosted-model')
})

it('does not reuse another workspace’s catalog for the same user', async () => {
  const account = {
    userId: 'tenant',
    kind: 'mistral-sub' as const,
    accessToken: 'id',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'org',
    plan: 'ws-a',
    connectedAt: 1,
    enabled: true,
  }
  storedRow.current = account
  const fetch = mockFetchSequence([
    {
      match: /model-catalog/,
      body: { models: [{ id: 'only-a', label: 'A', capabilities: { completion_chat: true, function_calling: true } }] },
    },
  ])
  expect((await modelAccounts.lechatMenu(account))[0]?.id).toBe('only-a')
  const other = { ...account, plan: 'ws-b', connectedAt: 2 }
  storedRow.current = other
  await modelAccounts.lechatMenu(other)
  expect(fetch.mock.calls.filter(([url]) => String(url).includes('model-catalog'))).toHaveLength(2)
})

it('rejects a missing pinned workspace without saving another tenant', async () => {
  const { stubEnv, unstubAllEnvs } = await import('./envStub.ts')
  stubEnv('MISTRAL_OAUTH_WORKSPACE_ID', 'missing-workspace')
  try {
    mockFetchSequence([
      { match: /openid-configuration/, body: discovery },
      { match: /oauth2\/token/, body: { id_token: idToken({ exp: 3_000_000_000 }), refresh_token: 'rt' } },
      { match: /workspaces/, body: { workspaces: [{ id: 'wrong', organization_id: 'wrong-org' }] } },
    ])
    const { state } = await modelAccounts.beginMistralSubAuth('pin')
    await expect(
      modelAccounts.completeMistralSubAuth('pin', `http://localhost/callback?code=c&state=${state}`),
    ).rejects.toThrow(/configured Mistral workspace/)
    expect(saved).toEqual([])
  } finally {
    unstubAllEnvs()
  }
})

it.each([429, 500, 503])('does not ask for a reconnect after an issuer %s', async (status) => {
  const { ModelAuthError } = await import('../server/models/openaiAgent.ts')
  const account = {
    userId: `transient-${status}`,
    kind: 'mistral-sub' as const,
    accessToken: 'old',
    refreshToken: 'rt',
    expiresAt: 0,
    accountId: 'org',
    plan: 'ws',
    connectedAt: 1,
    enabled: true,
  }
  storedRow.current = account
  mockFetchSequence([{ match: /oauth2\/token/, status, body: { error: 'temporarily_unavailable' } }])
  const error = await modelAccounts.withFreshToken(account).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(ModelAuthError)
  expect(writes).toEqual([])
})

it('times out a shared refresh, releases the lock, and allows a later retry', async () => {
  const account = {
    userId: 'timeout',
    kind: 'mistral-sub' as const,
    accessToken: 'old',
    refreshToken: 'rt',
    expiresAt: 0,
    accountId: 'org',
    plan: 'ws',
    connectedAt: 1,
    enabled: true,
  }
  storedRow.current = account
  const controller = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  const fetch = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      }),
  )
  vi.stubGlobal('fetch', fetch)
  const first = modelAccounts.withFreshToken(account)
  const second = modelAccounts.withFreshToken(account)
  const done = Promise.allSettled([first, second])
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(timeout).toHaveBeenCalledWith(10_000)
  controller.abort(new DOMException('Timed out', 'TimeoutError'))
  expect((await done).every((result) => result.status === 'rejected')).toBe(true)
  timeout.mockRestore()
  mockFetchSequence([
    { match: /oauth2\/token/, body: { id_token: idToken({ exp: 3_000_000_000 }), refresh_token: 'next' } },
  ])
  expect((await modelAccounts.withFreshToken(account)).refreshToken).toBe('next')
})

it('keeps simultaneous ChatGPT and Le Chat sign-ins separate, including bare codes', async () => {
  const fetch = mockFetchSequence([
    { match: /openid-configuration/, body: discovery },
    { match: /oauth2\/token/, body: { id_token: idToken({ exp: 3_000_000_000 }), refresh_token: 'mistral-rt' } },
    {
      match: /oauth\/token/,
      body: {
        access_token: 'openai-at',
        refresh_token: 'openai-rt',
        id_token: idToken({ 'https://api.openai.com/auth': { chatgpt_account_id: 'openai-account' } }),
      },
    },
    { match: /workspaces/, body: { workspaces: [{ id: 'ws', organization_id: 'org' }] } },
  ])
  const user = 'parallel-signins'
  const chatgpt = modelAccounts.beginChatgptAuth(user)
  const mistral = await modelAccounts.beginMistralSubAuth(user)
  await expect(
    modelAccounts.completeMistralSubAuth(user, `http://localhost/?code=wrong&state=${chatgpt.state}`),
  ).rejects.toThrow(/expired/)
  await expect(
    modelAccounts.completeChatgptAuth(user, `http://localhost/?code=wrong&state=${mistral.state}`),
  ).rejects.toThrow(/expired/)
  await modelAccounts.completeChatgptAuth(user, 'openai-code')
  await modelAccounts.completeMistralSubAuth(user, 'mistral-code')
  for (const [url, init] of fetch.mock.calls.filter(([url]) => /oauth2?\/token/.test(String(url)))) {
    const form = new URLSearchParams(expectText(init?.body))
    const start = new URL(String(url).includes('oauth2') ? mistral.url : chatgpt.url)
    const { createHash } = await import('node:crypto')
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(
      start.searchParams.get('code_challenge'),
    )
  }
  expect(saved.map((row) => (row as { kind: string }).kind)).toEqual(['chatgpt', 'mistral-sub'])
})
