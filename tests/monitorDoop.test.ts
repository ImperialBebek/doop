import { afterEach, expect, it, vi } from 'vitest'
import { destination, healthObserver, logObserver, probe, reporter, snapshot } from '../scripts/monitor-doop.ts'

const now = Date.UTC(2026, 0, 1, 12, 0, 5)
const stamp = (offset: number) => new Date(now + offset).toISOString()
const request = (id: number, offset: number, path = '/mcp', httpStatus = 502) =>
  JSON.stringify({ timestamp: stamp(offset), requestId: String(id), path, httpStatus })
const entry = (message: string, offset = 0) => JSON.stringify({ timestamp: stamp(offset), message })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('counts distinct API and MCP errors in a rolling minute across clock boundaries', () => {
  const nine = Array.from({ length: 9 }, (_, i) => request(i, -i * 1000, '/api/frames/private?secret', 500))
  const noise = [
    request(2, -9000),
    request(30, -60_000),
    request(31, -5000, '/relay/'),
    request(32, -3000, '/ws'),
    request(33, -5000, '/mcp', 499),
    request(34, 0, '/mcp-example'),
  ]
  expect(snapshot('HTTP', [...nine, ...noise].join('\n'), now).last).toBeUndefined()
  const latest = snapshot('HTTP', [...nine, ...noise, request(40, -59_999, '/mcp?secret', 599)].join('\n'), now)
  expect(latest).toEqual({ last: now, truncated: false })
})

it('recognizes fatal signals and watchdog shutdowns while ignoring deploys and transient stalls', () => {
  for (const message of [
    '[exit] server killed by SIGKILL (the memory limit or the platform): status 137 after 200 s; stop requested: 0',
    '[exit] server exited with status 1',
    '[exit] server killed by SIGABRT',
    '[stall] event loop blocked for 60197 ms, past STALL_EXIT_MS=60000: ending the process; in flight: private',
  ])
    expect(snapshot('process', entry(message), now).last).toBe(now)
  for (const message of [
    '[exit] server killed by SIGTERM: status 143',
    '[exit] server exited with status 0',
    '[exit] server killed by SIGKILL: status 137; stop requested: 1',
    '[stall] event loop blocked for 5500 ms; in flight: private',
  ])
    expect(snapshot('process', entry(message), now).last).toBeUndefined()
  expect(snapshot('process', entry('[exit] server killed by SIGKILL', -181_000), now).last).toBeUndefined()
})

it('coalesces overlapping polls and a watchdog exit, recovers and detects a later spike independently', () => {
  const out: string[] = []
  const observe = logObserver('process', (s) => out.push(s))
  const hit = snapshot('process', entry('[exit] server killed by SIGKILL: status 137; private'), now)
  observe(hit, now)
  observe(hit, now + 20_000)
  observe({ last: now + 500, truncated: false }, now + 40_000)
  observe(hit, now + 120_000)
  expect(out).toHaveLength(1)
  expect(out[0]).not.toContain('private')
  observe(hit, now + 160_000)
  expect(out[1]).toContain('No new unexpected exit')
  observe(hit, now + 170_000)
  expect(out).toHaveLength(2)
  observe({ last: now + 180_000, truncated: false }, now + 180_000)
  expect(out).toHaveLength(3)
})

it('reports broken log reads without declaring an incident over on missing or truncated data', () => {
  expect(() => snapshot('process', 'not JSON', now)).toThrow()
  expect(() => snapshot('HTTP', entry('wrong schema'), now)).toThrow()
  expect(() => snapshot('process', '{}', now)).toThrow()
  const out: string[] = []
  const observe = logObserver('HTTP', (s) => out.push(s))
  const partial = snapshot('HTTP', Array.from({ length: 5000 }, (_, i) => request(i, 0)).join('\n'), now)
  expect(partial.truncated).toBe(true)
  observe(partial, now)
  observe(undefined, now + 20_000)
  observe(undefined, now + 40_000)
  observe(undefined, now + 120_000)
  expect(out).toEqual([expect.stringContaining('5xx'), expect.stringContaining('incomplete')])
  observe({ truncated: false }, now + 140_000)
  expect(out.at(-1)).toContain('reads restored')
  observe({ truncated: false }, now + 260_000)
  expect(out.at(-1)).toContain('No new 5xx spike')
})

it('alerts after three consecutive probe failures and clears after two good checks', async () => {
  const out: string[] = []
  const check = healthObserver((s) => out.push(s))
  const url = new URL('https://example.invalid/healthz')
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: false }))
    .mockResolvedValueOnce(new Response('offline', { status: 503 }))
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(Response.json({ ok: true }))
  vi.stubGlobal('fetch', fetcher)
  for (let i = 0; i < 4; i++) check(await probe(url))
  expect(out).toEqual([expect.stringContaining('failed')])
  check(false)
  check(true)
  expect(out).toHaveLength(1)
  check(true)
  expect(out[1]).toContain('answering again')
})

it('requires explicit opt-in even if a webhook is already configured and refuses unsafe destinations', () => {
  vi.stubEnv('DOOP_MONITOR_WEBHOOK', 'https://example.invalid/private')
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  reporter(destination([]))('test')
  reporter(destination(['--watch']))('test')
  expect(send).not.toHaveBeenCalled()
  expect(() => destination(['--notify'])).toThrow('require')
  vi.stubEnv('DOOP_MONITOR_WEBHOOK', 'http://example.invalid/private')
  expect(() => destination(['--watch', '--notify'])).toThrow('HTTPS')
})

it('sends only the summary with redirects disabled and delivers queued recoveries in order', async () => {
  vi.stubEnv('DOOP_MONITOR_WEBHOOK', 'https://example.invalid/private')
  const send = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const logged = vi.spyOn(console, 'log').mockImplementation(() => {})
  const report = reporter(destination(['--watch', '--notify']))
  report('down')
  report('up')
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', body: JSON.stringify({ text: 'Doop · down' }) })
  expect(send.mock.calls[1]?.[1]).toMatchObject({ body: JSON.stringify({ text: 'Doop · up' }) })
  expect(JSON.stringify(logged.mock.calls)).not.toContain('private')
})
