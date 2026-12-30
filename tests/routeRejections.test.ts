import express from 'express'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AccessNotSaved } from '../server/workspaces/accessReads.ts'
import { emptyBodyByDefault, INTERNAL_ERROR, routeErrorAnswer } from '../server/http/http.ts'
import { CanvasLoadConflict } from '../server/canvas/canvasLifecycle.ts'
import { CanvasBusyError } from '../server/canvas/frames/frameChange/change.ts'
import { canvasRefusal, importRefusal, notSaved } from '../server/http/middleware/errors.ts'
import * as ingest from '../server/imports/ingest.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import { mountIngestRoutes } from '../server/imports/routes/sync.ts'

/* An async handler's rejection reaches the error handlers (Express 5 passes it to `next`; Express 4
   dropped it and the request was never answered), and the last one, routeErrorAnswer, answers it
   as JSON. Each request below that rejects would time out on Express 4. */

const ANSWER_WITHIN_MS = 5_000

describe('an async handler that rejects', () => {
  let base = ''
  let close = () => {}

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = express()
    app.use(express.json())
    app.use(emptyBodyByDefault)
    app.get('/rejects', async () => {
      await Promise.resolve()
      throw new Error('relation "secret_table" does not exist')
    })
    app.get('/rejects-with-nothing', vi.fn<() => Promise<never>>().mockRejectedValue(undefined))
    app.get('/rejects-with-odd-status', async () => {
      await Promise.resolve()
      throw Object.assign(new Error('odd'), { status: 404.5 })
    })
    app.get('/rejects-with-status', async () => {
      await Promise.resolve()
      throw Object.assign(new Error('not here'), { status: 404, expose: true })
    })
    app.get('/catches-itself', async (_req, res) => {
      try {
        await Promise.reject(new Error('conflict'))
      } catch {
        res.status(409).json({ error: 'its own answer' })
      }
    })
    app.get('/passes-on', async (_req, _res, next) => {
      await Promise.resolve()
      next()
    })
    app.get('/passes-on', (_req, res) => {
      res.json({ ok: true })
    })
    app.get('/sends-then-rejects', async (_req, res) => {
      res.json({ ok: true })
      throw new Error('after the answer')
    })
    app.post('/echo', (req, res) => {
      res.json(req.body)
    })
    app.post('/raw', express.raw({ type: () => true }), (req, res) => {
      res.json({ buffer: Buffer.isBuffer(req.body), text: Buffer.isBuffer(req.body) ? req.body.toString() : null })
    })
    app.use(
      '/mounted',
      async (_req, _res, next) => {
        await Promise.resolve()
        next()
      },
      express.Router().get('/rejects', async () => {
        await Promise.resolve()
        throw new Error('in a router')
      }),
    )
    const canvasRoutes = express.Router()
    canvasRoutes.get('/', async () => {
      await Promise.resolve()
      throw new Error('at a router’s root')
    })
    canvasRoutes.post('/:id/pages/:pageId/duplicate', async () => {
      await Promise.resolve()
      throw new Error('in a router, under a canvas')
    })
    app.use('/api/canvases', canvasRoutes)
    app.delete('/api/canvases/:id/guides/:guideId', async () => {
      await Promise.resolve()
      throw new Error('on the app, under a canvas')
    })
    app.get('/api/stale/:id', (_req, _res, next) => next())
    app.use('/middleware', async () => {
      await Promise.resolve()
      throw new Error('in middleware')
    })
    app.get(
      '/load-conflict',
      async () => {
        throw new CanvasLoadConflict()
      },
      importRefusal('import failed'),
    )
    app.get(
      '/busy',
      async () => {
        throw new CanvasBusyError()
      },
      importRefusal('import failed'),
    )
    app.get('/not-saved', async () => {
      throw new NotSaved(new Error('Failed query: update "workspaces"'))
    })
    app.get('/access-not-saved', async () => {
      throw new AccessNotSaved(new Error('Failed query: update "canvases"'))
    })
    app.get(
      '/import-not-saved',
      async () => {
        throw new NotSaved(new Error('Failed query: insert into "canvas_tokens"'))
      },
      importRefusal('import failed'),
    )
    mountIngestRoutes(app)
    app.use(notSaved)
    app.use(canvasRefusal)
    app.use(routeErrorAnswer)
    const server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    close = () => server.close()
  })

  afterAll(() => {
    close()
    vi.restoreAllMocks()
  })

  const fetchWithin = (path: string, init?: RequestInit) =>
    fetch(base + path, { ...init, signal: AbortSignal.timeout(ANSWER_WITHIN_MS) })

  it('asks for a retry when a canvas load cannot catch up with edits', async () => {
    const res = await fetchWithin('/load-conflict')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(await res.json()).toEqual({ error: new CanvasLoadConflict().message })
  })

  it('asks for a retry when a save cannot catch up with edits', async () => {
    const res = await fetchWithin('/busy')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(await res.json()).toEqual({ error: new CanvasBusyError().message })
  })

  it('says a change was not saved, and leaves sending it again to the person', async () => {
    const error = "Couldn't save that change. Try again."
    for (const [path, code] of [
      ['/not-saved', 'not_saved'],
      ['/import-not-saved', 'not_saved'],
      ['/access-not-saved', 'access_not_saved'],
    ] as const) {
      const res = await fetchWithin(path)
      expect(res.status, path).toBe(503)
      /* the browser sends a 503 with `Retry-After` again by itself */
      expect(res.headers.get('Retry-After'), path).toBeNull()
      expect(await res.json(), path).toEqual({ error, code })
    }
  })

  it('preserves the retry response when a sync upload cannot load the canvas', async ({ onTestFinished }) => {
    const conflict = new CanvasLoadConflict()
    const handle = vi.spyOn(ingest, 'handleIngest').mockRejectedValueOnce(conflict)
    onTestFinished(() => handle.mockRestore())
    const res = await fetchWithin('/ingest/test', { method: 'POST', body: '{}' })
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(await res.json()).toEqual({ error: conflict.message })
  })

  it('answers a JSON 500 with a generic body, not the error message', async () => {
    const res = await fetchWithin('/rejects')
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toMatch(/application\/json/)
    const body = await res.text()
    expect(JSON.parse(body)).toEqual({ error: INTERNAL_ERROR })
    expect(body).not.toContain('secret_table')
  })

  it('logs what failed for the server, without the query', async () => {
    const logged = vi.mocked(console.error)
    logged.mockClear()
    await fetchWithin('/rejects?code=secret-sign-in-code')
    expect(logged).toHaveBeenCalledWith('[error] route.unhandled GET /rejects', expect.any(Error))
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-sign-in-code')
  })

  it('answers a promise rejected with nothing', async () => {
    const res = await fetchWithin('/rejects-with-nothing')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: INTERNAL_ERROR })
  })

  it('answers in a router mounted under app.use and in async middleware', async () => {
    for (const path of ['/mounted/rejects', '/middleware']) {
      const res = await fetchWithin(path)
      expect(res.status, path).toBe(500)
      expect(await res.json()).toEqual({ error: INTERNAL_ERROR })
    }
  })

  /* Express restores `baseUrl` and `params` when an error leaves a router, and keeps only the
     router-relative `route.path`: the report must still name the whole route and the canvas */
  it.each([
    /* a mount the route list does not know keeps the route, and no word of its own */
    ['GET', '/mounted/rejects', '[error] route.unhandled GET /:id/rejects'],
    ['GET', '/api/canvases?x=1', '[error] route.unhandled GET /api/canvases'],
    [
      'POST',
      '/api/canvases/Ab3_xY-9kQ/pages/p_1/duplicate',
      '[error] route.unhandled POST /api/canvases/:id/pages/:pageId/duplicate canvas=Ab3_xY-9kQ',
    ],
    [
      'DELETE',
      '/api/canvases/Ab3_xY-9kQ/guides/g_1',
      '[error] route.unhandled DELETE /api/canvases/:id/guides/:guideId canvas=Ab3_xY-9kQ',
    ],
    /* no route matched: the path with its ids taken out, never as it was asked for */
    ['GET', '/middleware/Ab3_xY-9kQ/reviewer', '[error] route.unhandled GET /:id/:id/:id'],
    /* a route that passed the request on is not the one that failed */
    ['GET', '/api/stale/Ab3_xY-9kQ', null],
  ])('logs %s %s under its whole route', async (method, path, line) => {
    const logged = vi.mocked(console.error)
    logged.mockClear()
    const res = await fetchWithin(path, { method })
    if (line === null) {
      expect(res.status).toBe(404)
      expect(logged).not.toHaveBeenCalled()
    } else {
      expect(res.status).toBe(500)
      expect(logged).toHaveBeenCalledWith(line, expect.any(Error))
    }
  })

  it('keeps the status an error asks for, and its message when it is safe to show', async () => {
    const res = await fetchWithin('/rejects-with-status')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not here' })
  })

  it("leaves a handler's own catch answering as it did", async () => {
    const res = await fetchWithin('/catches-itself')
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'its own answer' })
  })

  it('lets an async handler pass on to the next one', async () => {
    const res = await fetchWithin('/passes-on')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('leaves a response already sent as it was', async () => {
    const res = await fetchWithin('/sends-then-rejects')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect((await fetchWithin('/passes-on')).status).toBe(200)
  })

  it("answers body-parser's refusal of malformed JSON as a JSON 400", async () => {
    const res = await fetchWithin('/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toMatch(/application\/json/)
    expect((await res.json()) as { error: string }).toHaveProperty('error')
  })

  it('reads a request with no JSON body as an empty object, as Express 4 did', async () => {
    const res = await fetchWithin('/echo', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})
  })

  it("leaves a route's own raw parser reading the body after the empty default", async () => {
    const res = await fetchWithin('/raw', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: 'bytes',
    })
    expect(await res.json()).toEqual({ buffer: true, text: 'bytes' })
  })

  it('answers 500 for an error whose status is not an HTTP status', async () => {
    const res = await fetchWithin('/rejects-with-odd-status')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: INTERNAL_ERROR })
  })
})
