import { afterEach, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'

/* canvas-actors: an actor canvas's frame filed while its HTML was out of memory gets its
   `asset_refs` worked out from its HTML read back, or from its HTML when its page is next read
   (server/canvas/actor/actorRefs.ts). Asset cleanup reads them, so they are never left stale quietly. */

const written = vi.hoisted(() => [] as { frameId: string; html: string }[])
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    writeAssetRefs: async (frame, html) => void written.push({ frameId: frame.id, html }),
  }),
)

const refs = await import('../server/canvas/actor/actorRefs.ts')
const { unloadHtml, setHtml } = await import('../server/canvas/frames/frameHtml.ts')

const unloaded = (id: string): Frame => {
  const frame = { id, canvasId: 'c1', name: id, x: 0, y: 0, width: 1, height: 1, createdAt: 1, updatedAt: 1 } as Frame
  unloadHtml(frame)
  return frame
}

afterEach(() => {
  written.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('works out the refs of a frame filed out of memory from its HTML read back', async () => {
  refs.readHtmlForRefsThrough(async () => '<img src="/a/new.png">')
  const frame = unloaded('f1')
  refs.noteRefsUnknown(frame)
  await vi.waitFor(() => expect(written).toEqual([{ frameId: 'f1', html: '<img src="/a/new.png">' }]))
  expect(refs.refsPending('f1')).toBe(false)
})

it('tries the read again, and works them out from the HTML when the page is read first', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let reads = 0
  refs.readHtmlForRefsThrough(() => {
    reads++
    return Promise.reject(new Error('fetch failed'))
  })
  const frame = unloaded('f2')
  refs.noteRefsUnknown(frame)
  await vi.advanceTimersByTimeAsync(600)
  expect(reads).toBe(2)
  expect(refs.refsPending('f2')).toBe(true)
  expect(written).toEqual([])
  /* its page is read: from that HTML, and no further read */
  setHtml(frame, '<img src="/a/loaded.png">')
  refs.refsHtmlLoaded(frame)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(written).toEqual([{ frameId: 'f2', html: '<img src="/a/loaded.png">' }])
  expect(reads).toBe(2)
})

it('says so when the HTML cannot be read at all, and leaves the refs to be worked out', async () => {
  vi.useFakeTimers()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  refs.readHtmlForRefsThrough(() => Promise.reject(new Error('fetch failed')))
  const frame = unloaded('f3')
  refs.noteRefsUnknown(frame)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(errors.mock.calls.some(([message]) => String(message).includes('asset refs'))).toBe(true)
  expect(refs.refsPending('f3')).toBe(true)
})

it('never writes refs a later change overtook', async () => {
  let release!: (html: string) => void
  const first = new Promise<string>((resolve) => (release = resolve))
  let calls = 0
  refs.readHtmlForRefsThrough(() => (++calls === 1 ? first : Promise.resolve('<p>newer</p>')))
  const frame = unloaded('f4')
  refs.noteRefsUnknown(frame)
  refs.noteRefsUnknown(frame)
  await vi.waitFor(() => expect(written).toEqual([{ frameId: 'f4', html: '<p>newer</p>' }]))
  release('<p>older</p>')
  /* the older read goes on in promise callbacks only: one turn runs them all */
  await new Promise((resolve) => setImmediate(resolve))
  expect(written).toEqual([{ frameId: 'f4', html: '<p>newer</p>' }])
})

it('bounds missing-row repairs and skips a waiting read satisfied by a page', async () => {
  const frames = ['m1', 'm2', 'm3', 'm4'].map(unloaded)
  const started: string[] = []
  let resume!: () => void
  const paused = new Promise<void>((resolve) => {
    resume = resolve
  })
  refs.readHtmlForRefsThrough(async (frame) => {
    started.push(frame.id)
    await paused
    return frame.id
  })
  for (const frame of frames) refs.noteRefsUnknown(frame)
  setHtml(frames[2]!, 'from page')
  refs.refsHtmlLoaded(frames[2]!)
  expect(started).toEqual(['m1', 'm2'])
  resume()
  await vi.waitFor(() => expect(written).toHaveLength(4))
  expect(started).toEqual(['m1', 'm2', 'm4'])
  expect(written).toContainEqual({ frameId: 'm3', html: 'from page' })
})

it('releases stuck actor read slots and retries after the deadline', async () => {
  vi.useFakeTimers()
  let attempts = 0
  refs.readHtmlForRefsThrough(async (frame) => {
    if (++attempts <= 2) return new Promise<string>(() => {})
    return frame.id
  })
  for (const id of ['slow1', 'slow2', 'elsewhere']) refs.noteRefsUnknown(unloaded(id))
  await vi.advanceTimersByTimeAsync(15_001)
  expect(written).toEqual([{ frameId: 'elsewhere', html: 'elsewhere' }])
  await vi.advanceTimersByTimeAsync(600)
  expect(written).toHaveLength(3)
})
