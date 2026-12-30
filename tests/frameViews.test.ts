import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { wakingMap } from '../shared/frameLift.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Frame } from '../shared/types.ts'
import { packSpans } from '../shared/compactSave.ts'
import { frameMapOf, keepFrameMap } from '../server/canvas/frames/frameMaps.ts'
import { frameView, viewPage } from '../server/canvas/frames/frameViews.ts'
import { canvasRoutes } from '../shared/api/canvases.ts'
import { viewMode, type FrameView } from '../shared/frameViews.ts'

it('negotiates only supported views and bounds the number of frame ids', () => {
  expect(viewMode({ mode: 'source', version: 1 })).toBe('source')
  expect(viewMode({ mode: 'composed', version: 1 })).toBe('composed')
  expect(viewMode({ mode: 'composed', version: 2 })).toBe('fallback')
  const { query } = canvasRoutes['GET /api/canvases/:id/frame-views']
  expect(query.parse({ frameId: 'one' })).toEqual({ mode: 'composed', version: 1, frameId: ['one'] })
  for (const frameId of ['', [], ['repeated', 'repeated'], Array.from({ length: 33 }, (_, i) => 'f' + i)])
    expect(query.safeParse({ frameId }).success).toBe(false)
})

it('pages compact views by the browser worker expansion budget', () => {
  const ids = ['a', 'b', 'c']
  const read = (frameId: string): FrameView => ({
    frameId,
    kind: 'source',
    source: '<div/>',
    updatedAt: 1,
    digest: 'digest',
  })
  const page = viewPage(ids, read, () => 4 * 1024 * 1024)
  expect(page.views.map((frame) => frame.frameId)).toEqual(['a', 'b'])
  expect(viewPage(ids, read, () => 9 * 1024 * 1024).views).toHaveLength(1)
  expect(viewPage(ids, read).views).toHaveLength(3)
  const mixed = viewPage(
    ids,
    (id) => (id === 'b' ? { frameId: id, kind: 'expanded', html: 'text', updatedAt: 1 } : read(id)),
    () => 4 * 1024 * 1024,
  )
  expect(mixed.views.map((frame) => frame.frameId)).toEqual(['a', 'b'])
})

it('limits the serialized UTF-8 response and always advances beyond oversized frames', () => {
  const ordinary = '🦀'.repeat(260000)
  const values = [
    ordinary,
    ordinary,
    'x'.repeat(90000),
    'x'.repeat(3 * 1024 * 1024),
    '"'.repeat(5 * 1024 * 1024),
    'last',
  ]
  const read = (frameId: string): FrameView => ({
    kind: 'composed',
    frameId,
    updatedAt: 1,
    rendered: 0,
    html: values[Number(frameId)]!,
  })
  const ids = values.map((_, i) => String(i))
  const seen: string[] = []
  while (ids.length) {
    const page = viewPage(ids, read)
    expect(page.views.length).toBeGreaterThan(0)
    const bytes = Buffer.byteLength(JSON.stringify(page))
    expect(bytes).toBeLessThanOrEqual((page.views.length === 1 ? 8 : 2) * 1024 * 1024)
    expect(page.views.map((view) => view.frameId)).toEqual(ids.splice(0, page.views.length))
    for (const view of page.views) seen.push(view.kind)
  }
  expect(seen).toEqual(['composed', 'composed', 'composed', 'composed', 'too-large', 'composed'])
})

describe('a frame whose map says what it is stored as', () => {
  const def = {
    ...blankComponent(() => 'cbadge0000', { name: 'Badge', by: 'Ada', now: 1 }),
    template: `<div data-doop-part="root">${'badge '.repeat(400)}</div>`,
    rev: 1,
  }
  const uses = (count: number) =>
    Array.from({ length: count }, (_, at) => `<doop-use component="cbadge0000" id="b${10000 + at}"></doop-use>`).join(
      '',
    )
  const resources = { tokens: [], themes: [], components: [def] }

  function mapped(source: string) {
    const { view, map } = wakingMap(source, [def], 'f')
    const frame = { id: 'f', canvasId: 'c', html: view, updatedAt: 2, rendered: 3 } as Frame
    keepFrameMap(frame, map)
    return frame
  }
  const digest = (html: string) => createHash('sha256').update(html, 'utf16le').digest('hex')

  it('goes to a browser as that, and written out to one that could not render it', () => {
    const source = `<main>${uses(20)}</main>`
    const frame = mapped(source)
    const stamp = { frameId: 'f', updatedAt: 2, rendered: 3 }
    expect(frameView(frame, resources, 'source', false, 'worker')).toEqual({
      ...stamp,
      kind: 'source',
      source,
      digest: digest(frame.html),
      spans: packSpans(frameMapOf(frame)!.spans),
    })
    expect(frameView(frame, resources, 'source', false, 'server')).toEqual({
      ...stamp,
      kind: 'expanded',
      html: frame.html,
    })
    expect(frameView(frame, resources, 'source', true, 'worker').kind).toBe('fallback')
  })

  it('goes as what it has become since it was last stored', () => {
    const frame = mapped(`<main><p>before</p>${uses(20)}</main>`)
    frame.html = frame.html.replace('before', 'after')
    expect(frameView(frame, resources, 'source', false, 'worker')).toMatchObject({
      kind: 'source',
      source: `<main><p>after</p>${uses(20)}</main>`,
      digest: digest(frame.html),
    })
  })

  it('goes written out once a component it uses is another', () => {
    const frame = mapped(`<main>${uses(20)}</main>`)
    const changed = { ...resources, components: [{ ...def }] }
    expect(frameView(frame, changed, 'source', false, 'worker').kind).toBe('expanded')
  })
})

it.each(['<main>plain</main>', '<main><b data-doop-instance="old">Old</b><i>beside</i></main>'])(
  'uses exact expansion for ordinary and mixed documents while retaining fallback boundaries: %s',
  (html) => {
    const frame = { id: 'f', canvasId: 'c', html, updatedAt: 2, rendered: 3 } as Frame
    const resources = { tokens: [], themes: [], components: [] }
    for (const renderer of ['worker', 'server'] as const) {
      const mode = viewMode({ mode: 'source', version: 1 })
      expect(frameView(frame, resources, mode, false, renderer)).toEqual({
        frameId: 'f',
        html,
        kind: 'expanded',
        updatedAt: 2,
        rendered: 3,
      })
      expect(frameView(frame, resources, mode, true, renderer)).toMatchObject({
        kind: 'fallback',
        readOnly: true,
        streaming: true,
        html,
      })
      const outside = viewMode({ mode: 'source', version: 2 })
      expect(frameView(frame, resources, outside, false, renderer)).toMatchObject({
        kind: 'fallback',
        readOnly: true,
        html,
      })
    }
  },
)
