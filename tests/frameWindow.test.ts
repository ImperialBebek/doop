import { afterEach, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import { FrameRenderer } from '../src/lib/frameRenderer'
import { readWindow, viewportOrder } from '../src/lib/frameWindow'

afterEach(() => vi.unstubAllGlobals())

const frames: Frame[] = Array.from({ length: 1000 }, (_, i) => ({
  id: String(i),
  canvasId: 'c',
  name: 'test',
  html: '1234',
  x: i * 200,
  y: 0,
  width: 100,
  height: 300,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'a',
}))

it('prioritizes the viewport without cutting off distant frames or a large overview', () => {
  const first = viewportOrder(frames, { x: 0, y: 0, zoom: 1 }, 800, 600)
  expect(first.indexOf('0')).toBeLessThan(first.indexOf('700'))
  const end = viewportOrder(frames, { x: -199500, y: 0, zoom: 1 }, 800, 600)
  expect(end.indexOf('999')).toBeLessThan(end.indexOf('0'))
  const overview = viewportOrder(
    [...frames, { ...frames[0]!, id: 'hidden', hidden: true }],
    { x: 0, y: 0, zoom: 0.001 },
    800,
    600,
  )
  expect(new Set(overview)).toEqual(new Set(frames.map((f) => f.id)))
})

const signal = new AbortController().signal
it('accepts the shorter server prefix when a worker cannot verify some outputs', async () => {
  const requested: URLSearchParams[] = []
  const renderer = new FrameRenderer()
  vi.spyOn(renderer, 'render').mockResolvedValue(['verified', null, null])
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const query = new URL(url, 'https://example.org').searchParams
    requested.push(query)
    const ids = query.getAll('frameId')
    const server = query.get('renderer') === 'server'
    expect(new Headers(init.headers).get('X-Doop-Render-Fallback')).toBe(server ? 'worker-unverified' : null)
    return Response.json({
      version: 1,
      views: (server ? ids.slice(0, 1) : ids).map((frameId) => ({
        frameId,
        updatedAt: server ? 2 : 1,
        rendered: 0,
        ...(server ? { kind: 'expanded', html: 'exact' } : { kind: 'source', source: 'ref', digest: 'hash' }),
      })),
    })
  })
  const read = await readWindow('c', ['a&b', 'c+d', 'z'], [], renderer, signal)
  expect(requested.map((q) => q.getAll('frameId'))).toEqual([
    ['a&b', 'c+d', 'z'],
    ['c+d', 'z'],
  ])
  expect(read).toEqual([
    { frameId: 'a&b', updatedAt: 1, rendered: 0, kind: 'expanded', html: 'verified' },
    { frameId: 'c+d', updatedAt: 2, rendered: 0, kind: 'expanded', html: 'exact' },
  ])
})

it('rejects empty, reordered and unrelated view responses', async () => {
  for (const ids of [[], ['b', 'a'], ['other'], ['a', 'b', 'c']]) {
    vi.stubGlobal('fetch', async () =>
      Response.json({ version: 1, views: ids.map((frameId) => ({ frameId, kind: 'expanded', html: 'bad' })) }),
    )
    await expect(readWindow('c', ['a', 'b'], [], new FrameRenderer(), signal)).rejects.toThrow(
      'Unexpected frame view order',
    )
  }
})

it('has the actor write out what it could not verify, and the server what the actor cannot show', async () => {
  const requested: string[][] = []
  const renderer = new FrameRenderer()
  vi.spyOn(renderer, 'render').mockResolvedValue(['verified', null])
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const query = new URL(url, 'https://example.org').searchParams
    requested.push(query.getAll('frameId'))
    expect(query.get('renderer')).toBe('server')
    /* the actor wrote out what this browser rendered differently: nothing here to report */
    expect(new Headers(init.headers).has('X-Doop-Render-Fallback')).toBe(false)
    return Response.json({
      version: 1,
      views: [{ frameId: 'streaming', updatedAt: 1, rendered: 3, kind: 'fallback', html: 'half', readOnly: true }],
    })
  })
  const source = (frameId: string) => ({
    frameId,
    updatedAt: 1,
    kind: 'source' as const,
    source: 'ref',
    digest: 'hash',
  })
  const read = vi.fn(async (ids: readonly string[], _signal: AbortSignal, whole?: true) =>
    whole
      ? ids.map((frameId) => ({ frameId, updatedAt: 1, kind: 'expanded' as const, html: 'exact' }))
      : [source('a'), { frameId: 'streaming', kind: 'unavailable' as const }, source('b')],
  )
  const views = await readWindow('c', ['a', 'streaming', 'b'], [], renderer, signal, { read })
  expect(read.mock.calls.map(([ids, , whole]) => [ids, whole])).toEqual([
    [['a', 'streaming', 'b'], undefined],
    [['b'], true],
  ])
  expect(requested).toEqual([['streaming']])
  expect(views).toMatchObject([
    { frameId: 'a', html: 'verified' },
    { frameId: 'streaming', kind: 'fallback', html: 'half' },
    { frameId: 'b', html: 'exact' },
  ])
})
