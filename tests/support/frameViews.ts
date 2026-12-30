import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { COMPOSES_HEADER } from '../../shared/frameCompose.ts'
import type { FrameViewPage } from '../../shared/frameViews.ts'
import type { Client } from '../harness.ts'

export async function exerciseFrameViews(client: Client, canvasId: string, id: string, source: string) {
  const url = '/api/canvases/' + canvasId + '/frame-views?frameId=' + id
  const read = async (query: string) => {
    const response = await client.req(url + query, { headers: { [COMPOSES_HEADER]: '1' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const page = (await response.json()) as FrameViewPage
    expect(page.version).toBe(1)
    return page.views
  }
  const [doc, missing] = await read('&frameId=absent')
  expect(missing).toEqual({ frameId: 'absent', kind: 'missing' })
  expect(doc).toMatchObject({ kind: 'composed', frameId: id })
  if (doc?.kind !== 'composed') throw new Error('missing composed view')
  expect(doc.html).toContain('>My note</b>')
  expect(doc.html).not.toContain('<doop-use ')
  expect(await read('&mode=source&version=1')).toEqual([
    { frameId: id, updatedAt: doc.updatedAt, rendered: doc.rendered, kind: 'source', source },
  ])
  const [expansion] = await read('&mode=source&renderer=server')
  if (expansion?.kind !== 'expanded') throw new Error('missing canonical expansion')
  expect(expansion.html).toContain('>My note</b>')
  const digest = createHash('sha256').update(expansion.html, 'utf16le').digest('hex')
  expect(await read('&mode=source&renderer=worker')).toEqual([
    { frameId: id, updatedAt: doc.updatedAt, rendered: doc.rendered, kind: 'source', source, digest },
  ])
  expect(await read('&mode=source&version=2&renderer=worker')).toEqual([{ ...doc, kind: 'fallback', readOnly: true }])
  expect(await read('&mode=source&version=2')).toEqual([{ ...doc, kind: 'fallback', readOnly: true }])
  expect((await client.get(url + '&frameId=' + id)).status).toBe(400)
  expect((await client.get(url + '&mode=unknown')).status).toBe(400)
  const ids = Array.from({ length: 32 }, (_, i) => 'missing-' + i)
  const more = (n: number) =>
    ids
      .slice(0, n - 1)
      .map((key) => '&frameId=' + key)
      .join('')
  for (const count of [20, 21, 32]) {
    const result = await read(more(count))
    expect(result.map((item) => item.frameId)).toEqual([id, ...ids.slice(0, count - 1)])
    expect(result.slice(1).every((item) => item.kind === 'missing')).toBe(true)
  }
  for (const extra of [
    more(33),
    more(21) + '&frameId=' + id,
    more(21) + '&mode=source&mode=composed',
    '&frameId[0]=other',
  ]) {
    expect((await client.get(url + extra)).status).toBe(400)
  }
}
