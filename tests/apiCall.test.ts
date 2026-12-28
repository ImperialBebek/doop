import { beforeEach, expect, it, vi } from 'vitest'
import { call } from '../src/lib/api'
import { COMPOSES_HEADER } from '../shared/frameCompose'

/* A route called by its key in shared/api (`call`, src/lib/api.ts): the request the server gets. */

const fetched = vi.fn<typeof fetch>()
beforeEach(() => {
  fetched.mockReset().mockImplementation(async () => new Response('[]'))
  vi.stubGlobal('fetch', fetched)
})
const asked = () => fetched.mock.calls[0]! as [string, RequestInit]

it('puts each parameter in its place in the path, whatever is in it', async () => {
  const pageId = 'c1:page1/ü?'
  await call('PUT /api/canvases/:id/pages/:pageId/flow-start', { id: 'c1', pageId, body: { frameId: null } })
  const [url, init] = asked()
  expect(url).toBe(`/api/canvases/c1/pages/${encodeURIComponent(pageId)}/flow-start`)
  expect(init).toMatchObject({ method: 'PUT', body: '{"frameId":null}' })
  expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', [COMPOSES_HEADER]: '1' })
})

it('sends the query it is given, and no body where there is none', async () => {
  const { signal } = new AbortController()
  await call('GET /api/canvases/:id/print-colors', { id: 'c1', query: { frames: 'f1,f2' }, signal })
  const [url, init] = asked()
  expect(url).toBe('/api/canvases/c1/print-colors?frames=f1%2Cf2')
  expect(init).toMatchObject({ method: 'GET', signal })
  expect(init).not.toHaveProperty('body')
})

it('repeats the name of a list in the query, and leaves out what is undefined', async () => {
  const query = { frameId: ['f1', 'f&2'], mode: 'source', renderer: undefined } as const
  await call('GET /api/canvases/:id/frame-views', { id: 'c1', query })
  expect(asked()[0]).toBe('/api/canvases/c1/frame-views?frameId=f1&frameId=f%262&mode=source')
})

it('sends a file as its bytes, with its type and its name beside them', async () => {
  const font = new File(['ttf'], 'Größe 1.ttf', { type: 'font/ttf' })
  await call('POST /api/fonts', { file: font, query: { workspace: undefined } })
  const [url, init] = asked()
  expect([url, init.method, init.body]).toEqual(['/api/fonts', 'POST', font])
  expect(init.headers).toEqual({ 'Content-Type': 'font/ttf', 'X-File-Name': 'Gr%C3%B6%C3%9Fe%201.ttf' })
  await call('POST /api/canvases/:id/assets', { id: 'c1', file: new Blob(['png']) })
  expect(fetched.mock.calls[1]![1]!.headers).toEqual({ 'Content-Type': 'application/octet-stream' })
})

/* never run: that these are refused is for the type checker to say */
export function refusedByTheTypeChecker() {
  // @ts-expect-error a route nobody defined
  void call('GET /api/nowhere')
  // @ts-expect-error without the page it is about
  void call('POST /api/canvases/:id/pages/:pageId/duplicate', { id: 'c1' })
  // @ts-expect-error without its body
  void call('POST /api/canvases/:id/comments', { id: 'c1' })
  // @ts-expect-error without its file
  void call('POST /api/me/avatar')
  // @ts-expect-error with a coordinate as text
  void call('POST /api/canvases/:id/comments', { id: 'c1', body: { text: 'Hi', pageId: 'p1', x: '1', y: 1 } })
  void call('GET /api/print/profiles').then(({ profiles }) => {
    // @ts-expect-error a profile has no such field
    void profiles[0]?.title
  })
}
