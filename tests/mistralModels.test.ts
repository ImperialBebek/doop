import { expectText } from './support/expectText.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { db } from '../server/db/index.ts'
import { modelAccounts as accounts } from '../server/db/schema.ts'
import { addPeople } from './support/people.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
vi.mock('../server/models/localAgentPreferences.ts', () => ({
  getLocalAgentPreference: async () => ({ enabled: false }),
}))
const { pickModel } = await import('../server/models/agentModel.ts')
const { getAccount, setAccountModel, setAccountEffort, withFreshToken, disconnect } =
  await import('../server/models/modelAccounts.ts')
const { accountsView, listRunners } = await import('../server/models/agentRunners.ts')
const { ModelConfigurationError, ModelUnavailableError } = await import('../server/models/openaiAgent.ts')

const catalog = [
  {
    id: 'mistral-vibe-cli-latest',
    label: 'Medium',
    capabilities: { completion_chat: true, function_calling: true, vision: true },
    parameters: { reasoning: ['none', 'high'] },
  },
  {
    id: 'mistral-large-4-0',
    label: 'Large',
    capabilities: { completion_chat: true, function_calling: true, vision: true },
    parameters: { reasoning: ['low', 'medium', 'high'] },
  },
  {
    id: 'hosted-text',
    label: 'Text',
    capabilities: { completion_chat: true, function_calling: true, vision: false },
    parameters: { reasoning: ['none', 'low', 'high'] },
  },
  { id: 'plain-model', label: 'Plain', capabilities: { completion_chat: true, function_calling: true, vision: true } },
]
const calls: { url: string; init?: RequestInit }[] = []
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
let generation = 0
const stored = async () => (await getAccount('alice', 'mistral-sub'))!

beforeEach(async () => {
  generation++
  await addPeople('alice')
  await db.insert(accounts).values({
    userId: 'alice',
    kind: 'mistral-sub',
    model: 'hosted-text',
    accessToken: 'id-a',
    refreshToken: 'refresh-a',
    accountId: 'org-a',
    plan: 'ws-a',
    expiresAt: Date.now() + 86_400_000,
    connectedAt: generation,
    updatedAt: generation,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return String(url).includes('model-catalog')
        ? json({ models: catalog })
        : json({ choices: [{ message: { content: 'Done' } }] })
    }),
  )
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  calls.length = 0
  await disconnect('alice', 'mistral-sub')
})

const request = {
  system: [],
  tools: [],
  maxTokens: 1024,
  messages: [
    {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'describe' },
        {
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'aW1hZ2U=' },
        },
      ],
    },
  ],
}

it('loads a cold catalog before choosing background work and preserves the saved hosted model', async () => {
  const model = await pickModel('alice')
  expect(model?.label).toContain('hosted-text')
  expect(model?.vision).toBe(false)
  await model!.run(request)
  const sent = JSON.parse(expectText(calls.find((call) => call.url.includes('chat/completions'))?.init?.body))
  expect(sent.model).toBe('hosted-text')
  expect(JSON.stringify(sent.messages)).not.toContain('image_url')
  expect(JSON.stringify(sent.messages)).toContain('image omitted')
  expect(calls.filter((call) => call.url.includes('model-catalog'))).toHaveLength(1)
})

it('reloads an expired catalog before validating a task-specific hosted model', async () => {
  await pickModel('alice')
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
  const model = await pickModel('alice', { provider: 'mistral-sub', model: 'hosted-text', effort: 'none' })
  await model!.run(request)
  const sent = JSON.parse(expectText(calls.find((call) => call.url.includes('chat/completions'))?.init?.body))
  expect(sent).toMatchObject({ model: 'hosted-text', reasoning_effort: 'none' })
  expect(calls.filter((call) => call.url.includes('model-catalog'))).toHaveLength(2)
})

it('fails explicitly when a selected model cannot be resolved, instead of substituting another model', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('unavailable', { status: 503 })),
  )
  const background = await pickModel('alice')
  const explicit = await pickModel('alice', { provider: 'mistral-sub', model: 'missing-model' })
  expect(background?.label).toContain('hosted-text')
  expect(explicit?.label).toContain('missing-model')
  await expect(background!.run(request)).rejects.toBeInstanceOf(ModelUnavailableError)
  await expect(explicit!.run(request)).rejects.toBeInstanceOf(ModelUnavailableError)
  expect((await stored()).model).toBe('hosted-text')
})

it('stores none, reports model-specific choices, and sends none unchanged', async () => {
  await setAccountEffort('alice', 'mistral-sub', 'none')
  expect((await stored()).effort).toBe('none')
  const view = await accountsView('alice')
  expect(view.accounts[0]).toMatchObject({ model: 'hosted-text', effort: 'none' })
  const runner = (await listRunners('alice')).runners[0]!
  expect(runner.models.find((m) => m.id === 'hosted-text')?.efforts).toEqual(['none', 'low', 'high'])
  expect(runner.efforts?.map((e) => e.id)).toEqual(['none', 'low', 'high'])
  await expect(setAccountEffort('alice', 'mistral-sub', 'medium')).rejects.toThrow('unsupported')
  const model = await pickModel('alice')
  await model!.run(request)
  const sent = JSON.parse(expectText(calls.find((call) => call.url.includes('chat/completions'))?.init?.body))
  expect(sent.reasoning_effort).toBe('none')
})

it('omits reasoning_effort for models whose catalog does not offer it', async () => {
  const model = await pickModel('alice', { provider: 'mistral-sub', model: 'plain-model', effort: 'high' })
  await model!.run(request)
  const sent = JSON.parse(expectText(calls.find((call) => call.url.includes('chat/completions'))?.init?.body))
  expect(sent).not.toHaveProperty('reasoning_effort')
})

it('does not merge a reconnected account’s tokens into an old tenant snapshot', async () => {
  const old = await stored()
  await db.update(accounts).set({
    accessToken: 'id-b',
    refreshToken: 'refresh-b',
    accountId: 'org-b',
    plan: 'ws-b',
    connectedAt: generation + 100,
  })
  await expect(withFreshToken(old)).rejects.toBeInstanceOf(ModelConfigurationError)
  expect(await withFreshToken(await stored())).toMatchObject({ accessToken: 'id-b', accountId: 'org-b', plan: 'ws-b' })
})

it('persists refreshed Le Chat credentials without overwriting preferences changed during the refresh', async () => {
  await db.update(accounts).set({ expiresAt: 0 })
  const snapshot = await stored()
  let release!: (response: Response) => void
  let startedResolve!: () => void
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  const fetch = vi.fn(async (url: unknown) => {
    if (String(url).includes('openid-configuration'))
      return json({ authorization_endpoint: 'https://auth.test/auth', token_endpoint: 'https://auth.test/token' })
    startedResolve()
    return new Promise<Response>((resolve) => {
      release = resolve
    })
  })
  vi.stubGlobal('fetch', fetch)
  const pending = withFreshToken(snapshot)
  await started
  await db.update(accounts).set({ model: 'plain-model', reasoningEffort: 'high' })
  const idToken = `header.${Buffer.from(JSON.stringify({ exp: 3_000_000_000 })).toString('base64url')}.sig`
  release(json({ id_token: idToken, refresh_token: 'rotated-a' }))
  expect(await pending).toMatchObject({ accessToken: idToken, refreshToken: 'rotated-a', model: 'hosted-text' })
  expect(await stored()).toMatchObject({
    accessToken: idToken,
    refreshToken: 'rotated-a',
    expiresAt: 3_000_000_000_000,
    model: 'plain-model',
    effort: 'high',
  })
  fetch.mockClear()
  expect(await withFreshToken(snapshot)).toMatchObject({ accessToken: idToken, refreshToken: 'rotated-a' })
  expect(fetch).not.toHaveBeenCalled()
})

it.each(
  ['reconnect', 'disconnect', 'rotation', 'same-token-reconnect'].flatMap((action) =>
    [false, true].map((refused) => ({ action, refused })),
  ),
)('does not let an old in-flight refresh overwrite $action (refused=$refused)', async ({ action, refused }) => {
  await db.update(accounts).set({ expiresAt: 0 })
  const old = await stored()
  let release!: (response: Response) => void
  let startedResolve!: () => void
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown) => {
      if (String(url).includes('openid-configuration'))
        return json({ authorization_endpoint: 'https://auth.test/auth', token_endpoint: 'https://auth.test/token' })
      startedResolve()
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    }),
  )
  const pending = withFreshToken(old)
  const failed = expect(pending).rejects.toBeInstanceOf(ModelConfigurationError)
  await started
  if (action === 'disconnect') await disconnect('alice', 'mistral-sub')
  else
    await db.update(accounts).set({
      accessToken: 'id-b',
      refreshToken: action === 'same-token-reconnect' ? 'refresh-a' : 'refresh-b',
      accountId: 'org-a',
      plan: 'ws-a',
      connectedAt: action === 'rotation' ? generation : generation + 100,
    })
  release(
    refused
      ? json({ error: 'invalid_grant' }, 400)
      : json({
          id_token: `header.${Buffer.from(JSON.stringify({ exp: 3_000_000_000 })).toString('base64url')}.sig`,
          refresh_token: 'rotated-a',
        }),
  )
  await failed
  if (action === 'disconnect') expect(await getAccount('alice', 'mistral-sub')).toBeNull()
  else
    expect(await stored()).toMatchObject({
      accessToken: 'id-b',
      refreshToken: action === 'same-token-reconnect' ? 'refresh-a' : 'refresh-b',
      accountId: 'org-a',
      plan: 'ws-a',
    })
})

it.each([false, true])('loads vision metadata before choosing an image describer (retry=%s)', async (retry) => {
  await db.update(accounts).set({ model: 'plain-model' })
  const { describerFor } = await import('../server/assets/imageDescriptions.ts')
  const describer = await describerFor(
    'alice',
    undefined,
    retry ? { describeProvider: 'mistral-sub', describePayerId: 'alice' } : undefined,
  )
  expect(describer).toMatchObject({ payerId: 'alice', model: { provider: 'mistral-sub', vision: true } })
  expect(calls.some((call) => call.url.includes('model-catalog'))).toBe(true)
})

it.each(['model', 'effort'])('does not save a %s validated against a previous sign-in', async (field) => {
  let release!: (value: Response) => void
  let startedResolve!: () => void
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      startedResolve()
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    }),
  )
  const pending =
    field === 'model'
      ? setAccountModel('alice', 'mistral-sub', 'hosted-text')
      : setAccountEffort('alice', 'mistral-sub', 'none')
  const rejected = expect(pending).rejects.toThrow('connected account changed')
  await started
  await db.update(accounts).set({
    accessToken: 'id-b',
    refreshToken: 'rt-b',
    accountId: 'org-b',
    plan: 'ws-b',
    connectedAt: generation + 100,
    model: 'new-model',
    reasoningEffort: 'high',
  })
  release(json({ models: catalog }))
  await rejected
  expect(await stored()).toMatchObject({ model: 'new-model', effort: 'high', accountId: 'org-b', plan: 'ws-b' })
})

it.each(['settings', 'composer'])('reports a revoked Le Chat sign-in immediately in %s', async (surface) => {
  await db.update(accounts).set({ expiresAt: 0, reasoningEffort: 'none' })
  const snapshot = await stored()
  const fetch = vi.fn(async (url: unknown) =>
    String(url).includes('openid-configuration')
      ? json({ authorization_endpoint: 'https://auth.test/auth', token_endpoint: 'https://auth.test/token' })
      : json({ error: 'invalid_grant', error_description: 'revoked' }, 400),
  )
  vi.stubGlobal('fetch', fetch)
  const result = surface === 'settings' ? (await accountsView('alice')).accounts : (await listRunners('alice')).runners
  expect(result[0]).toMatchObject({ signedOut: true, model: 'hosted-text' })
  expect(await stored()).toMatchObject({ model: 'hosted-text', effort: 'none', enabled: true, connectedAt: generation })
  expect(await stored()).not.toHaveProperty('refreshToken')
  expect(await stored()).not.toHaveProperty('accessToken')
  expect(await stored()).not.toHaveProperty('expiresAt')
  fetch.mockClear()
  // Old task snapshots and a new hosted-model task both need reconnect guidance.
  await expect(withFreshToken(snapshot)).rejects.toThrow('Reconnect your Le Chat account')
  const model = await pickModel('alice')
  await expect(model!.run(request)).rejects.toThrow('Reconnect your Le Chat account')
  expect(fetch).not.toHaveBeenCalled()
})

it.each([429, 503, 400])('keeps Le Chat connected after a non-grant token error (%s)', async (status) => {
  await db.update(accounts).set({ expiresAt: 0 })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown) =>
      String(url).includes('openid-configuration')
        ? json({ authorization_endpoint: 'https://auth.test/auth', token_endpoint: 'https://auth.test/token' })
        : json({ error: 'invalid_client' }, status),
    ),
  )
  expect((await accountsView('alice')).accounts[0]).not.toHaveProperty('signedOut')
  expect(await stored()).toMatchObject({ accessToken: 'id-a', refreshToken: 'refresh-a', expiresAt: 0 })
})
