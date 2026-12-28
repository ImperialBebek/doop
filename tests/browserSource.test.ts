import { createHash } from 'node:crypto'
import { Piscina } from 'piscina'
import { afterEach, expect, it, vi } from 'vitest'
import {
  cachedPropertySource,
  compactBrowserPage,
  rememberBrowserSource,
} from '../server/canvas/frames/browserSource.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { FrameView } from '../shared/frameViews.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import type { Frame } from '../shared/types.ts'

vi.mock('../server/canvas/components/componentRenderReports.ts', () => ({ reportRender: vi.fn() }))
afterEach(() => vi.restoreAllMocks())

const def = {
  ...blankComponent(() => 'cbadge0000', { name: 'Badge', by: 'Ada', now: 1 }),
  template: '<div data-doop-part="root">' + '🌱'.repeat(18000) + '</div>',
  rev: 1,
}
const source = '<doop-use component="cbadge0000" id="abc123"></doop-use>'
const html = wakingHtml(source, [def], 'one')
const item = (frameId: string, text: string = html) => ({
  kind: 'expanded' as const,
  frameId,
  html: text,
  updatedAt: 1,
  rendered: 0,
})

it('checks a large expansion once per definition snapshot and content digest, without touching the frame', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const original = item('one')
  const page: FrameView[] = [original]
  await compactBrowserPage('canvas', page, [def])
  expect(page[0]).toMatchObject({
    kind: 'source',
    updatedAt: 1,
    rendered: 0,
    digest: createHash('sha256').update(html, 'utf16le').digest('hex'),
  })
  const first = page[0]
  expect(original).toEqual(item('one'))
  const repeat: FrameView[] = [original]
  await compactBrowserPage('canvas', repeat, [def])
  expect(repeat[0]).toEqual(first)
  expect(run).toHaveBeenCalledTimes(1)
  const other: FrameView[] = [original]
  await compactBrowserPage('canvas', other, [{ ...def, rev: 2, template: '<div>Changed</div>' }])
  expect(other[0]).toBe(original)
  expect(run).toHaveBeenCalledTimes(2)
  const changed: FrameView[] = [item('one', html + '<p>Edited</p>')]
  await compactBrowserPage('canvas', changed, [def])
  expect(changed[0]).not.toEqual(first)
  expect(run).toHaveBeenCalledTimes(3)
})

it('keeps server HTML for an incorrect stored hint, missing or mixed definitions and a failed worker', async () => {
  rememberBrowserSource({ id: 'stale', canvasId: 'canvas', updatedAt: 1 } as Frame, source + '<p>Stale</p>')
  const original = [
    item('stale'),
    item('unknown', html + '<div data-doop-instance="other"></div>'),
    item('mixed', html + '<main data-doop-component="cbadge0000"></main>'),
    item('recover', html + '<i data-doop-lost-use="unavailable"></i>'),
    item('small', '<p>Ordinary</p>'),
  ]
  const page: FrameView[] = [...original]
  await compactBrowserPage('canvas', page, [def])
  expect(page).toEqual(original)
  vi.spyOn(Piscina.prototype, 'run').mockRejectedValueOnce(new Error('worker unavailable'))
  const failed: FrameView[] = [item('failed')]
  await compactBrowserPage('canvas', failed, [def])
  expect(failed).toEqual([item('failed')])
  await compactBrowserPage('canvas', failed, [def])
  expect(failed[0]?.kind).toBe('source')
})

it('bounds a stale expansion before it can repeat a large definition across a page', () => {
  expect(() =>
    wakingHtml(source.repeat(3), [def], 'one', undefined, undefined, { maxExpansionChars: html.length }),
  ).toThrow('Oversized component expansion')
})

it('only offers an exact, reconstructed browser source to the writer', async () => {
  const get = (frameId: string, version = 1, markup: string = html, current = def) =>
    cachedPropertySource('edits', frameId, version, markup, [current])
  const page: FrameView[] = [item('verified')]
  await compactBrowserPage('edits', page, [def])
  expect(get('verified')).toBe(source)
  expect(get('verified', 2)).toBeUndefined()
  expect(get('verified', 1, html + ' ')).toBeUndefined()
  expect(get('verified', 1, html, { ...def, rev: 2 })).toBeUndefined()

  rememberBrowserSource({ id: 'hint', canvasId: 'edits', updatedAt: 1 } as Frame, source)
  const hinted: FrameView[] = [item('hint')]
  await compactBrowserPage('edits', hinted, [def])
  expect(hinted[0]?.kind).toBe('source')
  expect(get('hint')).toBeUndefined()
})
