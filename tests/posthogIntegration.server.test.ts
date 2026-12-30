import type { RouteAnswer } from '../shared/api'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/* A stand-in PostHog: projects for the one key it knows, and HogQL answers
   picked by what the query reads. It records every query, so the tests can
   check that page addresses travel as bound values, never inside the SQL. */
const KEY = 'phx_' + 'a'.repeat(40)
const queries: { path: string; query: string; values: Record<string, unknown> }[] = []
let server: Server
let upstream: HttpServer
let upstreamBase: string
let owner: Client
let viewer: Client
let canvasId: string
let importedFrameId: string
let plainFrameId: string

function answer(query: string): unknown[][] {
  if (query === 'SELECT 1') return [[1]]
  if (query.includes('FROM heatmaps'))
    return [
      [700, 320, 9],
      [120, 48, 2],
    ]
  if (query.includes('reached'))
    return [
      [0, 10],
      [900, 30],
      [1800, 60],
    ]
  if (query.includes('count(DISTINCT $session_id)')) return [[1200, 800, 900]]
  if (query.includes('FROM sessions')) return [[600, 0.42, 31.5, 300]]
  if (query.includes('$pageleave')) return [[500, 0.55, 450, 300, 150, 40]]
  if (query.includes("countIf(event = '$rageclick')")) return [[12, 0]]
  if (query.includes("'$rageclick', '$dead_click'"))
    return [
      ['$autocapture', 'Start free trial', '/signup', 140, 120],
      ['$rageclick', 'Pricing toggle', null, 12, 9],
    ]
  if (query.includes('$prev_pageview_pathname')) return [['/signup', 80]]
  if (query.includes('session_replay_events')) return [['sess-1', '2026-10-30T10:00:00Z', 42000, 30, 1, 1]]
  if (query.includes('$current_url) AS url')) return [['https://shop.example/', 5000, 2100]]
  return []
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401)
        res.end(JSON.stringify({ detail: `bad key ${req.headers.authorization}` }))
        return
      }
      if (req.url?.startsWith('/api/organizations/@current/projects/')) {
        /* a big organization: a full first page of others, then the one we want */
        const offset = Number(new URL(req.url, 'http://x').searchParams.get('offset') ?? 0)
        const page =
          offset === 0
            ? {
                results: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, name: `Other ${i}` })),
                next: 'https://elsewhere.example/next',
              }
            : { results: [{ id: 42, name: 'Shop' }], next: null }
        res.end(JSON.stringify(page))
        return
      }
      const match = req.url?.match(/^\/api\/projects\/(\d+)\/query\/$/)
      if (match?.[1] === '42') {
        const { query } = JSON.parse(raw)
        queries.push({ path: req.url!, query: query.query, values: query.values ?? {} })
        res.end(JSON.stringify({ results: answer(query.query) }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, resolve))
  upstreamBase = `http://localhost:${(upstream.address() as AddressInfo).port}`
  server = await startServer({ POSTHOG_ALLOW_PRIVATE_HOSTS: 'true' })
  owner = await new Client(server).signUp('posthog-owner@test.dev', 'Owner')
  viewer = await new Client(server).signUp('posthog-viewer@test.dev', 'Viewer')
  const canvas = await (await owner.post('/api/canvases', { name: 'Landing page' })).json()
  canvasId = canvas.id
  const imported = await owner.post(`/api/canvases/${canvasId}/frames`, {
    name: 'shop.example',
    width: 1440,
    height: 3000,
    html: `<!doctype html><html><head><meta name="doop-import-source" content="${encodeURIComponent('https://shop.example/?utm=x')}"></head><body>Shop</body></html>`,
  })
  importedFrameId = (await imported.json()).id
  const plain = await owner.post(`/api/canvases/${canvasId}/frames`, {
    name: 'Draft',
    width: 1440,
    height: 900,
    html: '<!doctype html><html><body>Draft</body></html>',
  })
  plainFrameId = (await plain.json()).id
}, 60_000)

afterAll(async () => {
  await server?.stop()
  upstream?.close()
})

describe('PostHog connection', () => {
  it('rejects anything that is not a personal API key before calling PostHog', async () => {
    const res = await owner.post('/api/integrations/posthog/projects', { host: upstreamBase, key: 'phc_public' })
    expect(res.status).toBe(400)
    expect(queries).toHaveLength(0)
  })

  it('answers a refused key in its own words, not PostHog’s', async () => {
    const res = await owner.post('/api/integrations/posthog/projects', {
      host: upstreamBase,
      key: 'phx_' + 'b'.repeat(40),
    })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toContain('rejected this key')
    expect(JSON.stringify(body)).not.toContain('bbbb')
  })

  it('lists projects, then connects the picked one after a test query', async () => {
    const listed = await owner.post('/api/integrations/posthog/projects', { host: upstreamBase, key: KEY })
    const { projects }: RouteAnswer<'POST /api/integrations/posthog/projects'> = await listed.json()
    expect(projects).toHaveLength(101)
    expect(projects.at(-1)).toEqual({ id: '42', name: 'Shop' })

    expect(
      (await owner.post('/api/integrations/posthog/connect', { host: upstreamBase, key: KEY, projectId: '7' })).status,
    ).toBe(400)

    const res = await owner.post('/api/integrations/posthog/connect', { host: upstreamBase, key: KEY, projectId: '42' })
    expect(res.status).toBe(200)
    const status = await res.json()
    expect(status.posthog).toMatchObject({ connected: true, host: upstreamBase, accountName: 'Shop', projectId: '42' })
    expect(JSON.stringify(status)).not.toContain(KEY)
    expect(queries.at(-1)?.query).toBe('SELECT 1')
  })

  it('keeps each person’s connection their own', async () => {
    expect((await (await viewer.get('/api/integrations')).json()).posthog).toEqual({ connected: false })
  })
})

describe('PostHog heatmap on a frame', () => {
  it('reads the page the frame was imported from, at the frame’s width', async () => {
    const res = await owner.get(`/api/canvases/${canvasId}/posthog/heatmap?frameId=${importedFrameId}&type=rageclick`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ page: 'https://shop.example/', width: 1440, type: 'rageclick' })
    expect(body.points).toEqual([
      { x: 700, y: 320, n: 9 },
      { x: 120, y: 48, n: 2 },
    ])
    expect(body.reach).toHaveLength(3)
    const heatmap = queries.find((q) => q.query.includes('FROM heatmaps'))!
    expect(heatmap.values).toMatchObject({ type: 'rageclick', width: 1440, u1: 'https://shop.example', minW: 1224 })
    expect(heatmap.query).not.toContain('shop.example')
  })

  it('refuses frames that did not come from a website', async () => {
    const res = await owner.get(`/api/canvases/${canvasId}/posthog/heatmap?frameId=${plainFrameId}`)
    expect(res.status).toBe(400)
  })

  it('uses the viewer’s own connection, never the canvas owner’s', async () => {
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
    const res = await viewer.get(`/api/canvases/${canvasId}/posthog/heatmap?frameId=${importedFrameId}`)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('Connect PostHog')
  })

  it('stays private to people who can see the canvas', async () => {
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'none' })).status).toBe(200)
    const res = await viewer.get(`/api/canvases/${canvasId}/posthog/heatmap?frameId=${importedFrameId}`)
    expect(res.status).toBe(403)
  })
})

describe('PostHog automations over the API', () => {
  it('runs a watch by hand with the current reading, even below the line', async () => {
    const created = await owner.post('/api/automations', {
      name: 'Bounce watch',
      trigger: { type: 'posthog', url: 'https://shop.example/', metric: 'bounce', threshold: 90, days: 7 },
      steps: [{ type: 'pull', provider: 'posthog', url: 'https://shop.example/', canvasId }],
    })
    expect(created.status).toBe(200)
    const automation = await created.json()
    expect(automation.nextRunAt).toBeGreaterThan(Date.now())
    const run = await (await owner.post(`/api/automations/${automation.id}/run`, {})).json()
    expect(run.status).toBe('ok')
    expect(run.summary).toContain('PostHog: bounce rate on https://shop.example/ is 42% over 7 days (not above 90%)')
    expect(run.summary).toContain('bounce 42%')
    expect(run.summary).not.toContain('imported')
    /* the frame imported from this page (with a tracking query) was already here: nothing was added */
    const frames = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as { frames: unknown[] }
    expect(frames.frames).toHaveLength(2)
  })

  it('refuses to run a watch that has no page yet', async () => {
    const automation = await (
      await owner.post('/api/automations', {
        name: 'Bounce watch',
        trigger: { type: 'posthog', url: '', metric: 'bounce', threshold: 50, days: 7 },
        steps: [{ type: 'agent', title: 'Fix', prompt: 'Fix it', roles: ['doop'], canvasId }],
      })
    ).json()
    expect(automation.nextRunAt).toBeNull()
    expect((await owner.post(`/api/automations/${automation.id}/run`, {})).status).toBe(400)
  })

  it('answers a run by someone without PostHog with the reconnect it needs', async () => {
    const automation = await (
      await viewer.post('/api/automations', {
        name: 'Bounce watch',
        trigger: { type: 'posthog', url: 'https://shop.example/', metric: 'bounce', threshold: 50, days: 7 },
        steps: [],
      })
    ).json()
    const viewerCanvas = await (await viewer.post('/api/canvases', { name: 'Mine' })).json()
    await viewer.patch(`/api/automations/${automation.id}`, {
      steps: [{ type: 'agent', title: 'Fix', prompt: 'Fix it', roles: ['doop'], canvasId: viewerCanvas.id }],
    })
    const res = await viewer.post(`/api/automations/${automation.id}/run`, {})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'PostHog is not connected', failure: 'reconnect' })
  })
})

describe('PostHog disconnect', () => {
  it('forgets the key', async () => {
    const res = await owner.delete('/api/integrations/posthog')
    expect((await res.json()).posthog).toEqual({ connected: false })
    const heatmap = await owner.get(`/api/canvases/${canvasId}/posthog/heatmap?frameId=${importedFrameId}`)
    expect(heatmap.status).toBe(409)
  })
})
