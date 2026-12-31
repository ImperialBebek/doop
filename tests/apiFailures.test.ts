import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, call, errorMessage, reportedFetch, req } from '../src/lib/api'
import { onApiFailure, type ApiFailure } from '../src/lib/apiFailures'

/* src/lib/apiFailures.ts: the request helper reports a call the server failed, and the caller
   still gets the same ApiError. The sink here stands in for PostHog's. */

let reported: ApiFailure[] = []

function answer(status: number, body: object = { error: 'no' }, headers: Record<string, string> = {}) {
  const fetched = vi.fn(async () => new Response(JSON.stringify(body), { status, headers }))
  vi.stubGlobal('fetch', fetched)
  return fetched
}

beforeEach(() => {
  reported = []
  onApiFailure((failure) => reported.push(failure))
})

afterEach(() => {
  onApiFailure(null)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a failed API call', () => {
  it('only displays text from an error response', () => {
    const message = (body: object) => errorMessage(new ApiError(400, JSON.stringify(body)), 'Try again')
    expect(message({ error: 'Bad request', message: 'Details' })).toBe('Bad request')
    expect(message({ error: { code: 400 }, message: 'Invalid input' })).toBe('Invalid input')
    expect(message({ error: {}, message: [] })).toBe('Try again')
  })

  it('passes a binary upload and its raw response through the same failure reporter', async () => {
    const upload = new Blob(['document'])
    const request = answer(503)
    const response = await reportedFetch('/api/canvases/example/assets', { method: 'POST', body: upload })
    expect(request).toHaveBeenCalledWith('/api/canvases/example/assets', { method: 'POST', body: upload })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'no' })
    expect(reported).toHaveLength(1)
  })

  it('is reported once when the server failed, and thrown as the same ApiError', async () => {
    answer(500, { error: 'Could not duplicate the page. Please try again.' })

    const page = { id: 'Ab3_xY-9kQ', pageId: 'p1' }
    const failure = await call('POST /api/canvases/:id/pages/:pageId/duplicate', page).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({
      status: 500,
      body: { error: 'Could not duplicate the page. Please try again.' },
    })
    expect(reported).toEqual([
      { method: 'POST', route: '/api/canvases/:id/pages/:id/duplicate', status: 500, kind: 'http' },
    ])
  })

  it('is named by the pattern of its URL when it is not a call by its route', async () => {
    answer(500)
    await req('/api/v1/frames/Ab3_xY-9kQ/html?x=1', { method: 'post' }).catch(() => {})
    expect(reported).toEqual([{ method: 'POST', route: '/api/v1/frames/:id/html', status: 500, kind: 'http' }])
  })

  it('is a GET when the call names no method', async () => {
    answer(502)
    await expect(req('/api/canvases')).rejects.toBeInstanceOf(ApiError)
    expect(reported).toEqual([{ method: 'GET', route: '/api/canvases', status: 502, kind: 'http' }])
  })

  it.each([400, 401, 402, 403, 404, 409, 413, 422, 429])('is not reported for a %i', async (status) => {
    answer(status)
    await expect(req('/api/canvases/Ab3_xY-9kQ')).rejects.toMatchObject({ status })
    expect(reported).toEqual([])
  })

  it('is not reported for a 503 that says when to come back', async () => {
    answer(503, { error: 'the renderer is busy' }, { 'Retry-After': '10' })
    await expect(req('/api/frames/Ab3_xY-9kQ/screenshot.png')).rejects.toMatchObject({ status: 503, retryAfterS: 10 })
    expect(reported).toEqual([])
  })

  it('is reported for a 503 that says nothing more', async () => {
    answer(503)
    await expect(call('GET /api/me')).rejects.toMatchObject({ status: 503 })
    expect(reported).toEqual([{ method: 'GET', route: '/api/me', status: 503, kind: 'http' }])
  })

  it('reports nothing for a call that worked', async () => {
    answer(200, { ok: true })
    expect(await req('/api/me')).toEqual({ ok: true })
    expect(reported).toEqual([])
  })

  it('is reported once however often the same call fails within a minute', async () => {
    vi.useFakeTimers()
    answer(500)
    const poll = () => req('/api/local-agent/poll', { method: 'POST' }).catch(() => {})

    await poll()
    await poll()
    await poll()
    expect(reported).toHaveLength(1)

    vi.advanceTimersByTime(60_000)
    await poll()
    expect(reported).toHaveLength(2)
  })

  it('reports another route and another status apart', async () => {
    answer(500)
    await req('/api/canvases/aaaaaaaaa1').catch(() => {})
    await req('/api/frames/aaaaaaaaa1').catch(() => {})
    answer(502)
    await req('/api/frames/bbbbbbbbb2').catch(() => {})

    expect(reported.map((failure) => `${failure.status} ${failure.route}`)).toEqual([
      '500 /api/canvases/:id',
      '500 /api/frames/:id',
      '502 /api/frames/:id',
    ])
  })

  it('is reported as a network failure when no answer came, and rejects as fetch did', async () => {
    const lost = new TypeError('Failed to fetch')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(lost))

    await expect(req('/api/canvases/Ab3_xY-9kQ', { method: 'DELETE' })).rejects.toBe(lost)
    expect(reported).toEqual([{ method: 'DELETE', route: '/api/canvases/:id', status: 0, kind: 'network' }])
  })

  it('is not reported when the caller called the request off, or the browser is offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')))
    await expect(req('/api/me')).rejects.toMatchObject({ name: 'AbortError' })

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    vi.stubGlobal('navigator', { onLine: false })
    await expect(req('/api/me')).rejects.toBeInstanceOf(TypeError)

    expect(reported).toEqual([])
  })

  it('still throws the ApiError when the sink itself throws', async () => {
    onApiFailure(() => {
      throw new Error('analytics is broken')
    })
    answer(500)
    await expect(req('/api/me')).rejects.toBeInstanceOf(ApiError)
  })

  it('reports nothing with no sink (analytics off)', async () => {
    onApiFailure(null)
    answer(500)
    await expect(req('/api/me')).rejects.toBeInstanceOf(ApiError)
    expect(reported).toEqual([])
  })
})
