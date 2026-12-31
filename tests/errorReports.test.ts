import { expectText } from './support/expectText.ts'
import type express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* server/ops/errorReports.ts: an unexpected failure is logged and sent to PostHog error tracking as
   an `$exception`, with where it happened and nothing a person typed. server/ops/analytics.ts reads
   its key when it loads, so each test loads both afresh under the key it set. */

type Reports = typeof import('../server/ops/errorReports.ts')

interface Sent {
  api_key: string
  event: string
  distinct_id: string
  properties: Record<string, unknown> & {
    $exception_list: {
      type: string
      value: string
      mechanism: { handled: boolean; synthetic: boolean }
      stacktrace?: { type: string; frames: { filename: string; function?: string; in_app: boolean }[] }
    }[]
  }
}

let posted: Sent[] = []

async function load(key: string | null = 'phc_test'): Promise<Reports> {
  stubEnv('POSTHOG_KEY', key ?? undefined)
  stubEnv('VITE_POSTHOG_KEY', undefined)
  vi.resetModules()
  return import('../server/ops/errorReports.ts')
}

function request(fields: Partial<express.Request> & { userId?: string }): express.Request {
  const { userId, ...rest } = fields
  return { method: 'POST', baseUrl: '', params: {}, user: userId ? { id: userId } : undefined, ...rest } as never
}

const duplicateRequest = () =>
  request({
    userId: 'user_1',
    originalUrl: '/api/canvases/Ab3_xY-9kQ/pages/p_1/duplicate?token=secret-token',
    route: { path: '/api/canvases/:id/pages/:pageId/duplicate' },
    params: { id: 'Ab3_xY-9kQ', pageId: 'p_1' },
    body: { html: '<p>private design</p>' },
    headers: { cookie: 'session=secret-cookie', authorization: 'Bearer secret-bearer' },
  })

beforeEach(() => {
  posted = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(expectText(init.body)) as Sent)
      return new Response('{}')
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  unstubAllEnvs()
})

describe('reportError', () => {
  it('sends an $exception with the route pattern, the person and the canvas', async () => {
    const { reportError } = await load()
    reportError(new TypeError('copy is not iterable'), { where: 'pages.duplicate', req: duplicateRequest() })

    expect(posted).toHaveLength(1)
    const [sent] = posted
    expect(sent).toMatchObject({ api_key: 'phc_test', event: '$exception', distinct_id: 'user_1' })
    expect(sent!.properties).toMatchObject({
      source: 'server',
      where: 'pages.duplicate',
      method: 'POST',
      route: '/api/canvases/:id/pages/:pageId/duplicate',
      canvas_id: 'Ab3_xY-9kQ',
      status: 500,
      handled: true,
      $exception_level: 'error',
    })
    const [exception] = sent!.properties.$exception_list
    expect(exception).toMatchObject({
      type: 'TypeError',
      value: 'copy is not iterable',
      mechanism: { handled: true, synthetic: false },
    })
    const frames = exception!.stacktrace!.frames
    /* the frame that threw is last, and it is this file */
    expect(frames.at(-1)!.filename).toContain('errorReports.test.ts')
    expect(frames.at(-1)!.in_app).toBe(true)
  })

  it('sends nothing of the request but its pattern: no query, body, cookie or header', async () => {
    const { reportError } = await load()
    reportError(new Error('boom'), { where: 'pages.duplicate', req: duplicateRequest() })

    const wire = JSON.stringify(posted)
    for (const secret of ['secret-token', 'secret-cookie', 'secret-bearer', 'private design', 'p_1'])
      expect(wire).not.toContain(secret)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret-token')
  })

  it('logs the failure with where it happened, as the server log always had it', async () => {
    const { reportError } = await load()
    const error = new Error('boom')
    reportError(error, { where: 'pages.duplicate', req: duplicateRequest() })

    expect(console.error).toHaveBeenCalledWith(
      '[error] pages.duplicate POST /api/canvases/:id/pages/:pageId/duplicate user=user_1 canvas=Ab3_xY-9kQ',
      error,
    )
  })

  it('takes the ids out of the path itself when no route matched', async () => {
    const { reportError } = await load()
    reportError(new Error('boom'), {
      where: 'route.unhandled',
      req: request({ method: 'GET', originalUrl: '/api/frames/Zx9_Q1w2e3/versions?since=4' }),
    })

    expect(posted[0]!.properties.route).toBe('/api/frames/:id/versions')
  })

  it('names the whole route of a mounted router, whose prefix Express has taken back by then', async () => {
    const { reportError } = await load()
    const unwound = (originalUrl: string, path: string) => request({ originalUrl, baseUrl: '', route: { path } })
    reportError(new Error('a'), {
      where: 'route.unhandled',
      req: unwound('/api/workspaces/ws_1/folders/f_2?x=1', '/:id/folders/:folderId'),
    })
    reportError(new Error('b'), { where: 'route.unhandled', req: unwound('/api/model-account', '/') })
    reportError(new Error('c'), {
      where: 'route.unhandled',
      req: unwound('/api/canvases/Ab3_xY-9kQ/storybook/jobs/j_1', '/jobs/:jobId'),
    })

    expect(posted.map((sent) => sent.properties.route)).toEqual([
      '/api/workspaces/:id/folders/:folderId',
      '/api/model-account',
      '/api/canvases/:id/storybook/jobs/:jobId',
    ])
    /* the canvas is read from the path: the mount's own parameter is gone from req.params */
    expect(posted[2]!.properties.canvas_id).toBe('Ab3_xY-9kQ')
  })

  it('does not trust a route that does not fit the path, or one with a wildcard', async () => {
    const { reportError } = await load()
    const stale = request({ originalUrl: '/api/agents/reviewer', route: { path: '/api/stale/:id' } })
    const wildcard = request({ originalUrl: '/api/agents/reviewer/x', route: { path: '/{*splat}' } })
    reportError(new Error('a'), { where: 'route.unhandled', req: stale })
    reportError(new Error('b'), { where: 'route.unhandled', req: wildcard })

    expect(posted.map((sent) => sent.properties.route)).toEqual(['/api/agents/:id', '/api/agents/:id/:id'])
  })

  it('files a failure with nobody signed in under the server, without a person profile', async () => {
    const { reportError, SERVER_DISTINCT_ID } = await load()
    reportError(new Error('row lost'), { where: 'db.frames.write_lost', canvasId: 'canvas_9', handled: false })

    expect(posted[0]).toMatchObject({ distinct_id: SERVER_DISTINCT_ID })
    expect(posted[0]!.properties).toMatchObject({
      where: 'db.frames.write_lost',
      canvas_id: 'canvas_9',
      handled: false,
      $process_person_profile: false,
    })
    expect(posted[0]!.properties).not.toHaveProperty('route')
  })

  it('cuts a long message short and drops a failed query’s parameters', async () => {
    const { reportError } = await load()
    reportError(new Error(`Failed query: insert into frames\nparams: <p>private design</p>`), { where: 'db.write' })
    reportError(new Error('x'.repeat(5000)), { where: 'db.write' })

    expect(posted[0]!.properties.$exception_list[0]!.value).toBe('Failed query: insert into frames')
    expect(posted[1]!.properties.$exception_list[0]!.value).toHaveLength(500)
  })

  it('sends the cause under the error', async () => {
    const { reportError } = await load()
    reportError(new Error('could not save', { cause: new RangeError('connection reset') }), { where: 'db.write' })

    expect(posted[0]!.properties.$exception_list.map((entry) => entry.type)).toEqual(['Error', 'RangeError'])
  })

  it('reports something thrown that is no Error, without its content', async () => {
    const { reportError } = await load()
    reportError({ html: '<p>private design</p>' }, { where: 'process.unhandled_rejection', handled: false })
    reportError(undefined, { where: 'route.unhandled' })

    expect(posted).toHaveLength(2)
    expect(posted[0]!.properties.$exception_list[0]).toEqual({
      type: 'Error',
      value: 'Non-error thrown: object',
      mechanism: { handled: false, synthetic: true },
    })
  })

  it('reports one error once per window, then says how many it held back', async () => {
    vi.useFakeTimers()
    const { reportError } = await load()
    const fail = () => reportError(new Error('database is down'), { where: 'db.write' })

    for (let i = 0; i < 50; i++) fail()
    expect(posted).toHaveLength(1)
    expect(console.error).toHaveBeenCalledTimes(50)

    vi.advanceTimersByTime(5 * 60 * 1000)
    fail()
    expect(posted).toHaveLength(2)
    expect(posted[1]!.properties.occurrences_suppressed).toBe(49)
  })

  it('reports different errors apart, up to a cap a minute', async () => {
    vi.useFakeTimers()
    const { reportError } = await load()

    for (let i = 0; i < 500; i++) reportError(new Error(`failure ${i}`), { where: 'db.write' })
    expect(posted).toHaveLength(60)

    vi.advanceTimersByTime(60_000)
    reportError(new Error('a later failure'), { where: 'db.write' })
    expect(posted).toHaveLength(61)
  })

  it('does not report a refusal: a 4xx, a spent work budget, a busy renderer', async () => {
    const { reportError, isExpectedRefusal } = await load()
    const named = (name: string) => Object.assign(new Error('no'), { name })

    reportError(new Error('page limit'), { where: 'pages.duplicate', status: 400 })
    for (const name of [
      'WorkBudgetError',
      'RendererBusyError',
      'WriteRefusedError',
      'FrameVersionConflict',
      'NotSaved',
    ])
      reportError(named(name), { where: 'render' })

    expect(posted).toHaveLength(0)
    expect(isExpectedRefusal(new Error('boom'))).toBe(false)
    expect(isExpectedRefusal(new Error('boom'), 500)).toBe(false)
  })

  it('reports an SDK’s error whatever status it carries: that is what someone else answered us', async () => {
    const { reportError } = await load()
    reportError(Object.assign(new Error('Your card was declined.'), { statusCode: 402 }), { where: 'billing.webhook' })
    reportError(Object.assign(new Error('invalid x-api-key'), { status: 401 }), { where: 'route.unhandled' })
    expect(posted.map((event) => event.properties.status)).toEqual([500, 500])
  })

  it('only logs when PostHog is not configured', async () => {
    const { reportError } = await load(null)
    reportError(new Error('boom'), { where: 'pages.duplicate', req: duplicateRequest() })

    expect(fetch).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('never throws, whatever it is handed and whatever sending does', async () => {
    const { reportError } = await load()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('no network')
      }),
    )
    const hostile = {
      get method(): string {
        throw new Error('request already destroyed')
      },
    } as never

    expect(() => reportError(new Error('boom'), { where: 'a' })).not.toThrow()
    expect(() => reportError(new Error('boom'), { where: 'b', req: hostile })).not.toThrow()
    expect(() => reportError(Object.create(null), { where: 'c' })).not.toThrow()
  })

  it('does not wait for PostHog, and a rejected send is swallowed', async () => {
    const { reportError } = await load()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('posthog is down'))),
    )

    expect(reportError(new Error('boom'), { where: 'pages.duplicate' })).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})

describe('component render reports', () => {
  it('reports missing references with safe IDs, throttles repeats and keeps failures independent', async () => {
    await load()
    const { renderNotices, reportViewResults } = await import('../server/canvas/components/componentRenderReports.ts')
    const notify = renderNotices('canvas', 'frame', true)
    for (let i = 0; i < 100; i++)
      notify('', { kind: 'lost', name: 'private title', id: 'cbadge0000', why: 'private html' })
    notify('', { kind: 'lost', id: '<private/>', name: 'private', why: 'private' })
    notify('', { kind: 'failed', error: new Error('private HTML') })
    notify('', { kind: 'placeheld' })
    reportViewResults(
      'canvas',
      [{ frameId: 'frame', kind: 'expanded', updatedAt: 1, rendered: 1, html: 'private' }],
      'worker-timeout',
    )
    reportViewResults('canvas', [{ frameId: 'private', kind: 'missing' }], 'worker-error')
    reportViewResults('canvas', [{ frameId: 'large', kind: 'too-large' }], 'private')
    expect(posted.map((p) => p.event)).toEqual([
      'component_reference_missing',
      'component_reference_missing',
      'component_render_failed',
      'component_render_fallback',
      'component_render_failed',
    ])
    expect(posted[0]?.properties).toMatchObject({
      canvas_id: 'canvas',
      frame_id: 'frame',
      storage: 'actor',
      component_id: 'cbadge0000',
      $process_person_profile: false,
    })
    expect(posted[3]?.properties).toMatchObject({ storage: 'server', reason: 'worker-timeout' })
    expect(JSON.stringify([posted, vi.mocked(console.error).mock.calls])).not.toContain('private')
  })

  it('logs locally without a key and preserves the placeholder even if logging fails', async () => {
    await load(null)
    const { wakeFrame } = await import('../server/canvas/frames/frameRest.ts')
    const html = '<doop-use component="cbadge0000"></doop-use>'
    expect(wakeFrame('canvas', 'frame', html, [])).toContain('Missing component')
    expect(vi.mocked(console.error).mock.calls.flat()).toContain('component_reference_missing')
    vi.mocked(console.error).mockImplementation(() => {
      throw new Error('broken sink')
    })
    expect(wakeFrame('canvas', 'other', html, [])).toContain('Missing component')
    expect(posted).toHaveLength(0)
  })
})
