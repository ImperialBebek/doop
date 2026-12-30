import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const t = await import('../server/db/schema.ts')
const { afterCommit, recordUndo, restOn, storeRow } = await import('../server/db/writes/journal.ts')
const { requestOperation } = await import('../server/http/middleware/operation.ts')
const { anyone, routesOn } = await import('../server/http/apiRoute.ts')
const { canvasRefusal, notSaved, undoRequest, workBudgetRefusal } = await import('../server/http/middleware/errors.ts')
const { routeErrorAnswer } = await import('../server/http/http.ts')

/*
 * What a request is told, and when: its answer starts once Postgres has what it changed. The app's
 * own middleware and error handlers around a few routes, with Postgres answering when told to.
 */
let postgres: { answer: Promise<void>; settle: (error?: Error) => void }
let value = 'before'
let heard: string[] = []
let server: Server
let url = ''

function change() {
  recordUndo(() => (value = 'before'))
  value = 'after'
  storeRow('c1', (rows) => rows.put(t.canvases, { id: 'c1', name: value, createdAt: 1, updatedAt: 1 }))
  afterCommit(() => heard.push('room'))
}

beforeAll(async () => {
  const app = express()
  app.use(requestOperation)
  app.get('/read', (_req, res) => res.json({ value }))
  app.post('/write', (_req, res) => {
    change()
    res.status(201).set('Location', '/made').set('Cache-Control', 'public').cookie('seen', '1').json({ value })
  })
  /* its definition has words of its own for what goes wrong (`failure`) */
  routesOn(app)('POST /api/me/avatar', anyone, () => {
    change()
    return { image: value }
  })
  app.post('/write/streamed', (_req, res) => {
    change()
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    heard.push(`write says ${res.write('one ')}`)
    heard.push(`streaming ${res.headersSent}, ended ${res.writableEnded}`)
    res.write('two ')
    res.end('three')
  })
  app.post('/write/then-throw', (_req, res) => {
    change()
    res.json({ value })
    heard.push(`started ${res.headersSent}, ended ${res.writableEnded}`)
    throw new Error('after the answer')
  })
  app.post('/refused', () => {
    change()
    throw new Error('a refusal')
  })
  /* what a write does that finds its target gone: somebody's change, or so it seems */
  app.post('/write/gone', () => {
    restOn('c1')
    heard.push('looked')
    throw Object.assign(new Error('no such frame'), { status: 404, expose: true })
  })
  app.use(undoRequest, notSaved, workBudgetRefusal, canvasRefusal, routeErrorAnswer)
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => new Promise((resolve) => server.close(resolve)))

beforeEach(() => {
  value = 'before'
  heard = []
  let settle = (_error?: Error) => {}
  const answer = new Promise<void>((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve())))
  postgres = { answer, settle }
  vi.spyOn(RowBatch.prototype, 'store').mockImplementation(() => {
    heard.push('sent')
    return answer.then(() => void heard.push('stored'))
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const post = (path: string) =>
  fetch(url + path, { method: 'POST' }).then((response) => {
    heard.push('answered')
    return response
  })
const sent = () => vi.waitUntil(() => heard.includes('sent'))

it('answers once the rows are stored, with the answer as the handler gave it', async () => {
  const answering = post('/write')
  await sent()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(heard).toEqual(['sent'])
  postgres.settle()
  const response = await answering
  expect(heard).toEqual(['sent', 'stored', 'room', 'answered'])
  expect(response.status).toBe(201)
  expect(response.headers.get('location')).toBe('/made')
  expect(await response.json()).toEqual({ value: 'after' })
})

it('sends what a handler wrote in pieces in the order it wrote them', async () => {
  const answering = post('/write/streamed')
  await sent()
  postgres.settle()
  const response = await answering
  expect(response.headers.get('content-type')).toBe('text/plain')
  expect(await response.text()).toBe('one two three')
  expect(heard).toContain('write says true')
  expect(heard).toContain('streaming true, ended false')
})

it.each([
  ['', '/write'],
  [' of a route with words of its own', '/api/me/avatar'],
])('answers 503 and may be asked again when the rows%s were not stored, and nothing was changed', async (_of, path) => {
  const answering = post(path)
  await sent()
  postgres.settle(new Error('connection refused'))
  const response = await answering
  expect(response.status).toBe(503)
  expect(response.headers.get('retry-after')).toBe('1')
  expect(await response.json()).toEqual({ error: "Couldn't save that change. Try again.", code: 'not_saved' })
  expect(response.headers.get('content-type')).toContain('application/json')
  for (const name of ['location', 'cache-control']) expect(response.headers.has(name)).toBe(false)
  expect(value).toBe('before')
  expect(heard).toEqual(['sent', 'answered'])
})

it('answers 422 when it is the content the database cannot hold', async () => {
  const answering = post('/write')
  await sent()
  postgres.settle(Object.assign(new Error('invalid byte sequence'), { code: '22021' }))
  const response = await answering
  expect(response.status).toBe(422)
  expect(response.headers.has('retry-after')).toBe(false)
  expect(value).toBe('before')
})

it.each([
  ['once that is stored', undefined, 404],
  ['as 503 when that is undone', new Error('connection refused'), 503],
])('answers a refusal that rests on a change on its way %s', async (_when, failure, status) => {
  const writing = post('/write')
  await sent()
  const refused = post('/write/gone')
  await vi.waitUntil(() => heard.includes('looked'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(heard).not.toContain('answered')
  postgres.settle(failure)
  expect((await refused).status).toBe(status)
  await writing
})

it('keeps the first answer when the handler throws after it', async () => {
  const answering = post('/write/then-throw')
  await sent()
  postgres.settle()
  const response = await answering
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ value: 'after' })
  expect(heard).toContain('started true, ended true')
  expect(value).toBe('after')
})

it('asks Postgres nothing for a request that changed nothing, or whose handler threw', async () => {
  expect(await (await fetch(url + '/read')).json()).toEqual({ value: 'before' })
  expect((await post('/refused')).status).toBe(500)
  expect(value).toBe('before')
  expect(heard).toEqual(['answered'])
})

it('stores what a request changed although its client went away', async () => {
  const gone = new AbortController()
  const answering = fetch(url + '/write', { method: 'POST', signal: gone.signal })
  await sent()
  gone.abort()
  await expect(answering).rejects.toThrow()
  postgres.settle()
  await vi.waitUntil(() => heard.includes('room'))
  expect(value).toBe('after')
})
