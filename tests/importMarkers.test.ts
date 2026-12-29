import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { wakingMap } from '../shared/frameLift.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { forgetView, rendersOnRead } from '../server/canvas/frames/frameHtml.ts'
import { keepFrameMap } from '../server/canvas/frames/frameMaps.ts'
import { store } from '../server/canvas/store.ts'
import { onOperation } from '../server/canvas/workBudget.ts'
import { findImportedWebpageFrame } from '../server/imports/webpageImport.ts'
import type { Connection } from '../server/integrations/connections.ts'
import { importedFrameCount, wrapGeneratedHtml } from '../server/integrations/github.ts'
import { nextRepoFramePosition } from '../server/integrations/githubRecon.ts'
import { creativeHtml, pullCreatives, toCreative } from '../server/integrations/meta.ts'
import { runPostHogPull } from '../server/integrations/posthog/automation.ts'

/* An import looks through the canvas for what it brought in before. That reads each frame's own text
   (`textOf`, server/canvas/frames/storedText.ts): a canvas of large frames of components would otherwise
   be written out whole, on the thread that serves everyone. */

vi.mock('../server/integrations/posthog/connection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/posthog/connection.ts')>()),
  getConnection: async () => ({}),
}))
vi.mock('../server/integrations/posthog/insights.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/posthog/insights.ts')>()),
  pageInsights: async () => ({
    page: PAGE,
    traffic: {},
    as_landing_page: {},
    scroll_depth: {},
    totals: {},
    top_clicks: [],
    rage_clicks: [],
    dead_clicks: [],
    next_pages: [],
    recordings: [],
  }),
}))

const PAGE = 'https://shop.example/pricing'

const def: ComponentDef = {
  ...blankComponent(() => 'cpicture01', { name: 'Picture', by: 'Ada', now: 1 }),
  rev: 1,
  template: `<figure data-doop-part="root"><i data-doop-part="fill">${'x'.repeat(40_000)}</i></figure>`,
}
const USES = Array.from(
  { length: 10 },
  (_, at) => `<doop-use component="cpicture01" id="p${String(at).padStart(5, '0')}"></doop-use>`,
).join('')

/** A large frame held as its references, with nothing of it written out. */
function heldFrame(id: string, imported: string, place: Partial<Frame> = {}): Frame {
  const { view, map } = wakingMap(imported.replace('</body>', `${USES}</body>`), [def], id)
  const box = { x: 0, y: 0, width: 640, height: 400 }
  const frame = { id, canvasId: 'canvas', name: id, ...box, ...place, html: view } as Frame
  keepFrameMap(frame, map)
  forgetView(frame)
  expect(rendersOnRead(frame)).toBe(true)
  return frame
}

const plain = (id: string) => heldFrame(id, '<html><head></head><body></body></html>')
const webpage = (id: string, url: string) =>
  heldFrame(
    id,
    `<html><head><meta name="doop-import-source" content="${encodeURIComponent(url)}"></head><body></body></html>`,
  )
const repoScreen = (id: string, connectionId: string, place?: Partial<Frame>) =>
  heldFrame(
    id,
    wrapGeneratedHtml(
      '<html><head></head><body></body></html>',
      { id: connectionId, repo: 'a/b', branch: 'main' },
      { kind: 'page', route: '/', sourcePath: 'src/pages/index.tsx' },
    ),
    place,
  )

let operations: string[] = []
let stop = () => {}
beforeEach(() => {
  operations = []
  stop = onOperation({ begin: ({ name }) => operations.push(name), end: () => {} })
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const writtenOut = () => operations.filter((name) => name.startsWith('write out frame'))

it('sees a frame written out when its HTML is read', () => {
  expect(plain('other').html).toContain('xxxx')
  expect(writtenOut()).toEqual(['write out frame other'])
})

it('finds the frame of a page imported before', () => {
  const frames = [plain('other'), webpage('page', 'https://example.com/')]
  expect(findImportedWebpageFrame(frames, 'example.com')?.id).toBe('page')
  expect(findImportedWebpageFrame(frames, 'other.example')).toBeUndefined()
  expect(writtenOut()).toEqual([])
})

it('counts the frames of a repository and places the next one beside them', () => {
  const frames = [plain('other'), repoScreen('screen', 'conn', { x: 1180, y: 120 }), repoScreen('elsewhere', 'conn-2')]
  expect(importedFrameCount({ frames }, 'conn')).toBe(1)
  expect(nextRepoFramePosition(frames, 'conn', 640)).toEqual({ x: 1900, y: 120 })
  expect(writtenOut()).toEqual([])
})

it('leaves out the Meta ads the canvas has', async () => {
  const ad = { id: '42', name: 'Spring', creative: { id: '7', title: 'Spring', body: 'New in' } }
  const frames = [plain('other'), heldFrame('ad', creativeHtml(toCreative(ad), null))]
  vi.spyOn(store, 'getCanvas').mockReturnValue({ id: 'canvas', frames } as Canvas)
  vi.stubGlobal('fetch', async () => Response.json({ data: [ad] }))
  const pulled = await pullCreatives({
    connection: { accessToken: 'token', accounts: [{ id: 'act_1', name: 'Shop' }] } as Connection,
    accountId: 'act_1',
    filter: 'all',
    canvasId: 'canvas',
    ownerId: 'owner',
    actor: { name: 'Ada', kind: 'user', color: '#123456' },
  })
  expect(pulled).toMatchObject({ created: [], skipped: 1, total: 1 })
  expect(writtenOut()).toEqual([])
})

it('links the frame of the page a PostHog step reads', async () => {
  const frames = [plain('other'), webpage('page', `${PAGE}?utm=x`)]
  vi.spyOn(store, 'getCanvas').mockReturnValue({ id: 'canvas', frames } as Canvas)
  const pulled = await runPostHogPull(
    { id: 's1', type: 'pull', provider: 'posthog', url: PAGE, canvasId: 'canvas' },
    { ownerId: 'owner', actor: { name: 'Ada', kind: 'user', color: '#123456' } },
  )
  expect(pulled.url).toContain('frame=page')
  expect(writtenOut()).toEqual([])
})
