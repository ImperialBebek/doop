import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { gzipSync } from 'node:zlib'
import { apiBaseFrom, listProjects } from '../server/integrations/posthog/client.ts'
import { connect } from '../server/integrations/posthog/connection.ts'
import { pageAddress } from '../server/integrations/posthog/insights.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { addPeople } from './support/people.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const KEY = 'phx_' + 'c'.repeat(40)
let upstream: Server
let base: string

/* answers keyed by what each query reads; the shapes match PostHog's HogQL
   result rows (one array per row, in SELECT order) */
function answer(query: string): unknown[][] {
  if (query === 'SELECT 1') return [[1]]
  if (query.includes('count(DISTINCT $session_id)')) return [[1000, 700, 800]]
  if (query.includes('FROM sessions')) return [[400, 0.5, 20, 200]]
  if (query.includes('$pageleave')) return [[200, 0.4, 150, 80, 30, 10]]
  if (query.includes("countIf(event = '$rageclick')")) return [[7, 3]]
  if (query.includes("'$rageclick', '$dead_click'"))
    return [
      ['$autocapture', 'Buy now', '/checkout?token=private#receipt', 90, 70],
      ['$autocapture', 'Try again', '../retry?code=private', 5, 3],
      ['$rageclick', 'Size guide', 'https://user:private@guide.example/size?key=private#private', 7, 5],
      ['$rageclick', 'More', '//user:private@guide.example/more#private', 2, 1],
      ['$rageclick', 'Offer', 'https:user:private@guide.example/offer', 1, 1],
      ['$dead_click', '', 'mailto:private@example.com', 3, 3],
      ['$dead_click', 'Help', 'javascript:private()', 1, 1],
      ['$dead_click', 'Jump', '#private', 1, 1],
      ['$dead_click', 'Invalid', '\u0000//private@guide.example/size', 1, 1],
      ['$dead_click', 'Empty', null, 1, 1],
    ]
  if (query.includes('$prev_pageview_pathname')) return [['/checkout', 60]]
  if (query.includes('session_replay_events')) return [['abc/1', '2026-10-30T10:00:00Z', 61400, 12, 0, 1]]
  if (query.includes('$current_url) AS url')) return [['https://shop.example/', 5000, 2100]]
  return []
}

beforeAll(async () => {
  await addPeople('alice')
  upstream = createServer((req, res) => {
    if (req.headers.authorization === 'Bearer redirect' && !req.url?.includes('redirected')) {
      res.writeHead(302, { Location: '/api/organizations/redirected' })
      res.end()
      return
    }
    if (req.headers.authorization === 'Bearer compressed') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
      res.end(gzipSync(JSON.stringify({ results: [{ id: 1, name: 'x'.repeat(4 * 1024 * 1024) }] })))
      return
    }
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.startsWith('/api/organizations/')) {
        res.end(JSON.stringify({ results: [{ id: 9, name: 'Shop' }] }))
        return
      }
      res.end(JSON.stringify({ results: answer(JSON.parse(raw).query.query) }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, resolve))
  base = `http://localhost:${(upstream.address() as AddressInfo).port}`
  stubEnv('POSTHOG_ALLOW_PRIVATE_HOSTS', 'true')
  await connect('alice', { host: base, key: KEY, projectId: '9' })
}, 30_000)

afterAll(async () => {
  unstubAllEnvs()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

async function withClient(ownerId: string, run: (client: Client) => Promise<void>) {
  const server = buildMcpServer(ownerId, ownerId)
  const client = new Client({ name: 'posthog-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  try {
    await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

function json(result: Awaited<ReturnType<Client['callTool']>>) {
  const [first] = result.content as { type: string; text: string }[]
  return JSON.parse(first!.text) as Record<string, unknown>
}

describe('PostHog MCP tools', () => {
  it('summarises a page for the agent, with recordings linked into PostHog', async () => {
    await withClient('alice', async (client) => {
      const result = await client.callTool({ name: 'get_page_insights', arguments: { url: 'shop.example/#top' } })
      expect(result.isError).toBeFalsy()
      const body = json(result)
      expect(body).toMatchObject({
        page: 'https://shop.example/',
        project: 'Shop',
        traffic: { pageviews: 1000, visitors: 700, sessions: 800 },
        as_landing_page: { entries: 400, bounce_rate_pct: 50, median_session_seconds: 20 },
        exit_rate_pct: 25,
        scroll_depth: { measured_visits: 200, median_reach_pct: 40, reached_pct: { '25': 75, '50': 40, '95': 5 } },
        top_clicks: [
          { label: 'Buy now', href: '/checkout', clicks: 90, people: 70 },
          { label: 'Try again', href: '../retry' },
        ],
        rage_clicks: [
          { label: 'Size guide', href: 'https://guide.example/size', clicks: 7 },
          { label: 'More', href: 'https://guide.example/more' },
          { label: 'Offer', href: 'https://guide.example/offer' },
        ],
        dead_clicks: [
          { label: '(no text)', href: null },
          { label: 'Help', href: null },
          { label: 'Jump', href: null },
          { label: 'Invalid', href: null },
          { label: 'Empty', href: null },
        ],
        next_pages: [{ path: '/checkout', views: 60 }],
      })
      expect(JSON.stringify(result.content)).not.toContain('private')
      expect(body.recordings).toEqual([
        {
          url: `${base}/project/9/replay/abc%2F1`,
          started: '2026-10-30T10:00:00Z',
          active_seconds: 61,
          clicks: 12,
          console_errors: 0,
          rage_clicked: true,
        },
      ])
    })
  })

  it('lists the pages PostHog has data for', async () => {
    await withClient('alice', async (client) => {
      const body = json(await client.callTool({ name: 'list_posthog_pages', arguments: { days: 7 } }))
      expect(body).toEqual({
        project: 'Shop',
        days: 7,
        pages: [{ url: 'https://shop.example/', views: 5000, visitors: 2100 }],
      })
    })
  })

  it('tells an agent without a connection where to get one', async () => {
    await withClient('bob', async (client) => {
      const result = await client.callTool({ name: 'get_page_insights', arguments: { url: 'https://shop.example' } })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('Connect PostHog on the Integrations page')
    })
  })

  it('describes the redesign loop in the agent guide', async () => {
    await withClient('alice', async (client) => {
      expect(client.getInstructions() ?? '').not.toBe('')
      const tools = (await client.listTools()).tools.map((tool) => tool.name)
      expect(tools).toEqual(expect.arrayContaining(['get_page_insights', 'list_posthog_pages']))
    })
  })
})

describe('PostHog response limits', () => {
  it('refuses redirects instead of sending the key to another endpoint', async () => {
    await expect(listProjects({ apiBase: base, apiKey: 'redirect' })).rejects.toThrow('redirects')
  })

  it('caps the decoded bytes even for compressed responses', async () => {
    const message = await listProjects({ apiBase: base, apiKey: 'compressed' }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(message).toContain('unexpected response')
  })
})

describe('PostHog addresses', () => {
  it('knows the clouds by name and maps their ingestion hosts to the app', () => {
    stubEnv('POSTHOG_ALLOW_PRIVATE_HOSTS', 'false')
    expect(apiBaseFrom('us')).toBe('https://us.posthog.com')
    expect(apiBaseFrom('EU')).toBe('https://eu.posthog.com')
    expect(apiBaseFrom('https://eu.i.posthog.com')).toBe('https://eu.posthog.com')
    expect(apiBaseFrom('https://app.posthog.com/project/1')).toBe('https://us.posthog.com')
    expect(apiBaseFrom('posthog.example.com')).toBe('https://posthog.example.com')
  })

  it('refuses plain http and private hosts unless the server allows them', () => {
    stubEnv('POSTHOG_ALLOW_PRIVATE_HOSTS', 'false')
    expect(() => apiBaseFrom('http://posthog.example.com')).toThrow('https://')
    expect(() => apiBaseFrom('https://localhost:8000')).toThrow()
    expect(() => apiBaseFrom('https://10.0.0.5')).toThrow()
    stubEnv('POSTHOG_ALLOW_PRIVATE_HOSTS', 'true')
    expect(apiBaseFrom('http://posthog.internal:8000')).toBe('http://posthog.internal:8000')
  })

  it('matches a page with or without its trailing slash, ignoring query and fragment', () => {
    expect(pageAddress('https://shop.example/pricing/?ref=ad#plans')).toMatchObject({
      url: 'https://shop.example/pricing',
      u1: 'https://shop.example/pricing',
      u2: 'https://shop.example/pricing/',
      p1: '/pricing',
      p2: '/pricing/',
      host: 'shop.example',
    })
    expect(pageAddress('shop.example')).toMatchObject({ url: 'https://shop.example/', p1: '/', p2: '/' })
  })
})
