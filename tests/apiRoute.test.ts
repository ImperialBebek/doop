import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Anthropic from '@anthropic-ai/sdk'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Stripe from 'stripe'
import { SENT, anyone, refuse, routesOn, type Gate } from '../server/http/apiRoute.ts'
import { INTERNAL_ERROR, routeErrorAnswer } from '../server/http/http.ts'
import { InputError } from '../server/http/inputError.ts'
import { MAX_AVATAR_BYTES } from '../shared/avatar.ts'

/* What a route defined in shared/api does with a request (server/http/apiRoute.ts), on an app with a few
   of the real definitions and handlers of our own. */

let server: Server
let steps: string[]
/** what a handler told to fail throws */
let failure: Error
beforeEach(() => {
  steps = []
  failure = new Error('no space on /srv/assets')
})

/** Lets in whoever does not ask to be turned away. */
const doorman: Gate<{ id: string }, { guest: string }> = {
  load: (_req, _res, next) => {
    steps.push('load')
    next()
  },
  admit: (req) => {
    steps.push('gate')
    return req.headers['x-refuse'] ? refuse(403, 'not you') : { guest: `guest of ${req.params.id}` }
  },
}

beforeAll(async () => {
  const app = express().use(express.json())
  const on = routesOn(app)
  on('PUT /api/canvases/:id/pages/:pageId/flow-start', doorman, ({ guest, params, body }) => {
    steps.push('handler')
    if (body.frameId === 'gone') return refuse(409, { error: 'moved', now: 'f2' }, { 'Retry-After': '3' })
    return [{ id: params.pageId, name: `${guest}: ${body.frameId}` }]
  })
  on('PATCH /api/frames/:id', anyone, ({ body, res }) => {
    res.type('text/plain').send(JSON.stringify(body))
    return SENT
  })
  on('POST /api/me/avatar', anyone, async ({ file }) => {
    const photo = file.toString()
    if (photo === 'text') throw new InputError('choose an image file')
    if (photo === 'lost') throw failure
    return { image: photo }
  })
  on('DELETE /api/me/avatar', anyone, () => Promise.reject(failure))
  on('GET /api/canvases/:id/frame-views', anyone, ({ query }) => ({
    version: 1,
    views: query.frameId.map((frameId) => ({ frameId, kind: 'missing' as const })),
  }))
  const mounted = express.Router()
  routesOn(mounted, '/api/canvases')('GET /api/canvases/:id/print-colors', doorman, ({ query }) => ({
    colors: [{ hex: query.frames ?? 'none', uses: 1 }],
    printColors: [],
  }))
  app.use('/api/canvases', mounted)
  app.use(routeErrorAnswer)
  await new Promise<void>((resolve) => (server = app.listen(0, '127.0.0.1', () => resolve())))
})
afterAll(() => server?.close())

async function ask<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, retryAfter: res.headers.get('Retry-After'), body: (text && JSON.parse(text)) as T }
}
const flowStart = (body?: unknown, headers?: Record<string, string>) =>
  ask('PUT', '/canvases/c1/pages/p1/flow-start', body, headers)

describe('a defined route', () => {
  it('loads, asks the gate, checks the body and answers with what the handler returns', async () => {
    expect(await flowStart({ frameId: 'f1' })).toMatchObject({
      status: 200,
      body: [{ id: 'p1', name: 'guest of c1: f1' }],
    })
    expect(steps).toEqual(['load', 'gate', 'handler'])
  })

  it('turns a caller away before it says what is wrong with the body', async () => {
    expect(await flowStart({ frameId: 5 }, { 'X-Refuse': '1' })).toMatchObject({
      status: 403,
      body: { error: 'not you' },
    })
    expect(steps).toEqual(['load', 'gate'])
  })

  it('refuses a wrong body before the handler, in the definition’s own words or naming the field', async () => {
    expect(await flowStart({ frameId: 5 })).toMatchObject({
      status: 400,
      body: { error: 'frameId must be a string or null' },
    })
    expect(steps).toEqual(['load', 'gate'])
    const wrong = async (body: unknown) => (await ask('PATCH', '/frames/f1', body)).body
    expect(await wrong({ name: 5 })).toEqual({ error: 'name: Expected string, received number' })
    expect(await wrong({ width: 'wide' })).toEqual({ error: 'width: must be a finite number' })
    expect(await wrong({ compact: { length: 1 } })).toEqual({ error: 'compact.checksum: Required' })
    expect(await wrong([])).toEqual({ error: 'body: Expected object, received array' })
  })

  it('reads no body as an empty one, and drops the fields the definition does not name', async () => {
    expect(await ask('PATCH', '/frames/f1')).toMatchObject({ status: 200, body: {} })
    expect((await ask('PATCH', '/frames/f1', { name: 'Home', approval: 'done' })).body).toEqual({ name: 'Home' })
  })

  it('answers a refusal with its status, body and headers', async () => {
    expect(await flowStart({ frameId: 'gone' })).toEqual({
      status: 409,
      retryAfter: '3',
      body: { error: 'moved', now: 'f2' },
    })
  })

  it('hands over a file as its bytes, whatever type it says it is, up to its limit', async () => {
    const upload = (file: Blob, type: string) => ask('POST', '/me/avatar', file, { 'Content-Type': type })
    expect(await upload(new Blob(['png']), 'image/png')).toMatchObject({ status: 200, body: { image: 'png' } })
    expect(await upload(new Blob(['gif']), 'text/plain')).toMatchObject({ status: 200, body: { image: 'gif' } })
    expect(await ask('POST', '/me/avatar')).toMatchObject({ status: 200, body: { image: '' } })
    expect((await upload(new Blob(['x'.repeat(MAX_AVATAR_BYTES + 1025)]), 'image/png')).status).toBe(413)
  })

  it('answers input it cannot use with why, and a failure with the definition’s text or a general one', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const upload = (photo: string) => ask('POST', '/me/avatar', new Blob([photo]), { 'Content-Type': 'image/png' })
    expect(await upload('text')).toMatchObject({ status: 400, body: { error: 'choose an image file' } })
    expect(logged).not.toHaveBeenCalled()
    /* an SDK's error carries the status its own server answered ours with */
    const declined = new Stripe.errors.StripeCardError({ message: 'Your card was declined.', statusCode: 402 })
    const badKey = new Anthropic.APIError(401, undefined, 'invalid x-api-key', undefined)
    expect([declined.statusCode, badKey.status]).toEqual([402, 401])
    for (failure of [failure, declined, badKey]) {
      expect(await upload('lost'), failure.message).toMatchObject({
        status: 500,
        body: { error: 'the photo could not be saved — try again' },
      })
      expect(await ask('DELETE', '/me/avatar')).toMatchObject({ status: 500, body: { error: INTERNAL_ERROR } })
    }
    expect(logged).toHaveBeenCalledTimes(6)
    logged.mockRestore()
  })

  it('leaves the HTTP layer’s own refusals as they are', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const json = { 'Content-Type': 'application/json' }
    expect(await ask('PATCH', '/frames/f1', new Blob(['{"name":']), json)).toMatchObject({
      status: 400,
      body: { error: 'Unexpected end of JSON input' },
    })
    expect(await ask('PATCH', '/frames/f1', { html: 'x'.repeat(200_000) })).toMatchObject({
      status: 413,
      body: { error: 'request entity too large' },
    })
    expect(await ask('PATCH', '/frames/%E0%A4%A', {})).toMatchObject({ status: 400, body: { error: 'Bad request' } })
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('has its query read flat: a repeated name is a list, and one with brackets a name of its own', async () => {
    const ids = Array.from({ length: 32 }, (_, i) => `f${i}`)
    const views = (query: string) => ask<{ views: { frameId: string }[] }>('GET', `/canvases/c1/frame-views?${query}`)
    const all = ids.map((id) => `frameId=${id}`).join('&')
    expect((await views(all)).body.views.map(({ frameId }) => frameId)).toEqual(ids)
    expect((await views('frameId=f1')).body.views).toHaveLength(1)
    for (const query of ['frameId=f1&frameId[0]=f2', 'frameId=f1&frameId[]=f2', `${all}&frameId=f0`, ''])
      expect((await views(query)).status, query).toBe(400)
  })

  it('is registered on a mounted router by its whole path, and has its query checked', async () => {
    const colors = async (query: string) =>
      (await ask<{ colors: { hex: string }[] }>('GET', `/canvases/c1/print-colors${query}`)).body.colors[0]!.hex
    expect([await colors('?frames=f1,f2'), await colors('')]).toEqual(['f1,f2', 'none'])
    expect(() => routesOn(express.Router(), '/api/fonts')('GET /api/print/profiles', anyone, () => SENT)).toThrow(
      'GET /api/print/profiles is not under /api/fonts',
    )
  })
})

/* never run: that these are refused is for the type checker to say */
export function refusedByTheTypeChecker() {
  const on = routesOn(express())
  // @ts-expect-error a route nobody defined
  on('GET /api/nowhere', anyone, () => SENT)
  // @ts-expect-error `profiles` is missing from the answer
  on('GET /api/print/profiles', anyone, () => ({}))
  // @ts-expect-error the gate reads `:id`, which this path does not have
  on('GET /api/print/profiles', doorman, () => ({ profiles: [] }))
  on('PUT /api/canvases/:id/pages/:pageId/flow-start', doorman, ({ body, params }) => {
    // @ts-expect-error the body has no such field
    void body.frame
    // @ts-expect-error the path has no such parameter
    void params.frameId
    return []
  })
  on('GET /api/me/onboarding', anyone, ({ file }) => {
    // @ts-expect-error a route without a file has no bytes
    void file.length
    return { profile: null }
  })
}
