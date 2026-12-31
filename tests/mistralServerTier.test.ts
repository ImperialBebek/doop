import { expectText } from './support/expectText.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub'

/**
 * DOOP_AGENT_PROVIDER=mistral: the free tier runs on the server's own
 * La Plateforme key over the Chat Completions transport — the same one the
 * mistral-key account uses — with the URL a fixed constant (a configurable
 * endpoint would be an SSRF target, like the other server tiers).
 */
const mocks = vi.hoisted(() => ({
  preference: vi.fn(),
  accounts: vi.fn(),
  online: vi.fn(),
  stored: vi.fn((): { provider: string }[] => []),
  fetch: vi.fn(),
}))
vi.mock('../server/db/index.ts', () => ({
  db: { select: () => ({ from: () => ({ where: async () => mocks.stored() }) }) },
}))
vi.mock('../server/models/localAgentPreferences.ts', () => ({ getLocalAgentPreference: mocks.preference }))
vi.mock('../server/models/modelAccounts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/models/modelAccounts.ts')>()),
  getAccounts: mocks.accounts,
}))
vi.mock('../server/models/localAgentRuns.ts', () => ({ localAgentRuns: { online: mocks.online, start: vi.fn() } }))
vi.stubGlobal('fetch', mocks.fetch)
import { pickModel, serverDescriber, serverTierInfo } from '../server/models/agentModel.ts'

const request = {
  system: [{ text: 'Design', cache: true }],
  tools: [],
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxTokens: 1024,
}

function stubMistralTier() {
  stubEnv('DOOP_AGENT_PROVIDER', 'mistral')
  stubEnv('MISTRAL_API_KEY', 'mistral-server-key-test')
}

function completion(text: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: text } }] }),
  }
}

afterEach(() => {
  vi.clearAllMocks()
  mocks.stored.mockReturnValue([])
  mocks.accounts.mockResolvedValue([])
  mocks.preference.mockResolvedValue({ enabled: false })
  mocks.online.mockReturnValue(false)
  unstubAllEnvs()
})

describe('the mistral server tier', () => {
  it('is selected by DOOP_AGENT_PROVIDER and reports ready only with a key', () => {
    stubEnv('DOOP_AGENT_PROVIDER', 'mistral')
    stubEnv('MISTRAL_API_KEY', undefined)
    expect(serverTierInfo()).toEqual({ provider: 'mistral', ready: false })
    stubEnv('MISTRAL_API_KEY', 'mistral-server-key-test')
    expect(serverTierInfo()).toEqual({ provider: 'mistral', ready: true })
  })

  it('runs unpicked work on the server key, posting Chat Completions to api.mistral.ai', async () => {
    stubMistralTier()
    mocks.fetch.mockResolvedValue(completion('Done'))
    const model = await pickModel('alice')
    expect(model).toMatchObject({ provider: 'mistral', label: 'Doop (mistral-large-4)' })
    expect(model?.userId).toBeUndefined()
    expect(await model!.run(request)).toMatchObject({ stop_reason: 'end_turn' })
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.mistral.ai/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer mistral-server-key-test')
    const body = JSON.parse(expectText(init.body))
    expect(body.model).toBe('mistral-large-4')
    expect(body.max_tokens).toBe(1024)
    /* the system blocks join into one string on this transport */
    expect(body.messages[0]).toMatchObject({ role: 'system', content: 'Design' })
  })

  it('honours a DOOP_AGENT_MISTRAL_MODEL override', async () => {
    stubMistralTier()
    stubEnv('DOOP_AGENT_MISTRAL_MODEL', 'mistral-small-4')
    mocks.fetch.mockResolvedValue(completion('Hej'))
    const model = await pickModel(undefined)
    expect(model?.label).toBe('Doop (mistral-small-4)')
    await model!.run(request)
    expect(JSON.parse(expectText((mocks.fetch.mock.calls[0] as [string, RequestInit])[1].body)).model).toBe(
      'mistral-small-4',
    )
  })

  it('describes images on Mistral Small, like the Anthropic tier uses Haiku', () => {
    stubMistralTier()
    const describer = serverDescriber('mistral')
    expect(describer).toMatchObject({ provider: 'mistral', label: 'Doop (mistral-small-4)' })
    expect(serverDescriber('mistral')?.run).toBeTypeOf('function')
  })

  it('surfaces a rejected key as a server-credentials error, not "reconnect your account"', async () => {
    stubMistralTier()
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'invalid api key',
      body: null,
    })
    const model = await pickModel('alice')
    await expect(model!.run(request)).rejects.toThrow(/MISTRAL_API_KEY/)
  })
})
