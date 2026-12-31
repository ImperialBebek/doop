import { expectText } from './support/expectText.ts'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* MCP clients can re-initialize every few seconds. Count only the first connection per day. */

stubEnv('POSTHOG_KEY', 'phc_test')
const { captureDaily, captureDurable } = await import('../server/ops/analytics.ts')

const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')))
vi.stubGlobal('fetch', fetchMock)

type SentEvent = { event: string; distinct_id: string; properties: Record<string, unknown> }
function sent(): SentEvent[] {
  return fetchMock.mock.calls.map(
    (call: unknown[]) => JSON.parse(expectText((call[1] as RequestInit).body)) as SentEvent,
  )
}

/** lets a send's answer reach captureDaily */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  fetchMock.mockClear()
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  unstubAllEnvs()
})

it('sends the first connection of the day and drops the repeats', () => {
  vi.setSystemTime(new Date('2026-12-10T08:00:00Z'))
  captureDaily('u1', 'custom_agent_connected', { kind: 'mcp', agent_client: 'codex' }, 'codex')
  vi.setSystemTime(new Date('2026-12-10T23:59:00Z'))
  captureDaily('u1', 'custom_agent_connected', { kind: 'mcp', agent_client: 'codex' }, 'codex')
  expect(sent()).toEqual([
    expect.objectContaining({
      event: 'custom_agent_connected',
      distinct_id: 'u1',
      properties: { kind: 'mcp', agent_client: 'codex' },
    }),
  ])
})

it('counts each person and each client on its own', () => {
  vi.setSystemTime(new Date('2026-11-01T08:00:00Z'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  captureDaily('u1', 'custom_agent_connected', {}, 'claude-code')
  captureDaily('u2', 'custom_agent_connected', {}, 'codex')
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  expect(sent().map((e) => e.distinct_id)).toEqual(['u1', 'u1', 'u2'])
})

it('tells long client names apart by a digest of them', () => {
  vi.setSystemTime(new Date('2026-09-01T08:00:00Z'))
  const long = 'x'.repeat(1_000_000)
  captureDaily('u1', 'custom_agent_connected', {}, `${long}a`)
  captureDaily('u1', 'custom_agent_connected', {}, `${long}b`)
  captureDaily('u1', 'custom_agent_connected', {}, `${long}a`)
  expect(sent()).toHaveLength(2)
})

it('tries again on the next connection when PostHog did not take the event', async () => {
  vi.setSystemTime(new Date('2026-08-01T08:00:00Z'))
  fetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }))
  fetchMock.mockRejectedValueOnce(new Error('network'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  await settled()
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  await settled()
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  await settled()
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  expect(sent()).toHaveLength(3)
})

it('sends once for a burst of connections while the first is on its way', async () => {
  vi.setSystemTime(new Date('2026-07-01T08:00:00Z'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  await settled()
  expect(sent()).toHaveLength(1)
})

it('sends again on the next UTC day', () => {
  vi.setSystemTime(new Date('2026-10-01T23:59:00Z'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  vi.setSystemTime(new Date('2026-10-02T00:01:00Z'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  expect(sent()).toHaveLength(2)
})

it('keeps today’s key when a previous day’s request fails late', async () => {
  vi.setSystemTime(new Date('2026-10-04T23:59:00Z'))
  fetchMock.mockRejectedValueOnce(new Error('late failure'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  vi.setSystemTime(new Date('2026-10-05T00:01:00Z'))
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  await settled()
  captureDaily('u1', 'custom_agent_connected', {}, 'codex')
  expect(sent()).toHaveLength(2)
})

it('retries a transient failure with the same event id', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect(await captureDurable('u1', 'account_email_changed')).toBe(true)
  expect(sent()).toHaveLength(2)
  expect(sent()[0]).toMatchObject({ uuid: expect.any(String) })
  expect(sent()[1]).toEqual(sent()[0])
})

it('stops on rejected input without logging the person or payload', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    fetchMock.mockResolvedValueOnce(new Response('private response', { status: 400 }))
    expect(await captureDurable('private user', 'account_email_changed', { email: 'private' })).toBe(false)
    expect(sent()).toHaveLength(1)
    expect(logged).toHaveBeenCalledOnce()
    expect(JSON.stringify(logged.mock.calls)).not.toContain('private')
  } finally {
    logged.mockRestore()
  }
})
