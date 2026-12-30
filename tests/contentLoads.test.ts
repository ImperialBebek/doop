import { beforeEach, expect, it, vi } from 'vitest'
import type { LoadedContent } from '../server/canvas/canvasContent.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { Canvas } from '../shared/types.ts'

/* store.loadContent and store.content.loadOthers: a canvas whose components live in its actor must
   load or fail loudly; a canvas it only reads from (a library) that cannot be read is left
   out; and nothing is worked out again for a canvas that is loaded with its reach. */

/** what each canvas's actor answers; a canvas named here as an Error is away */
const actorsHold = new Map<string, LoadedContent | Error>()
const reads: string[] = []

/* a canvas not in memory has no row here */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/canvas/actor/actorContent.ts', () => ({
  loadActorContent: (canvasId: string) => {
    reads.push(canvasId)
    const held = actorsHold.get(canvasId)
    return held instanceof Error || !held ? Promise.reject(held ?? new Error('no such actor')) : Promise.resolve(held)
  },
}))

vi.mock('../server/accounts/auth.ts', () => ({}))
vi.mock('../server/workspaces/workspaces.ts', () => ({ linkSharingAllowed: () => true }))
vi.mock('../server/render/componentThumbnails.ts', () => ({}))
const { publishedCanvas } = await import('../server/canvas/routes/community.ts')
const { store } = await import('../server/canvas/store.ts')
const { CanvasContentNotLoadedError } = await import('../server/canvas/canvasContent.ts')

const def = (id: string) => ({ id, name: id, rev: 1, history: [] }) as unknown as ComponentDef
const holds = (...ids: string[]): LoadedContent => ({ components: ids.map(def), tokens: [], themes: undefined })
const source = (id: string): Canvas => ({
  id,
  name: id,
  createdAt: 1,
  updatedAt: 1,
  frames: [],
  frameStore: 'actor',
})

const reach = vi.fn<(canvas: Canvas) => string[]>()

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  actorsHold.clear()
  reads.length = 0
  reach.mockReset()
  store.canvases.clear()
  store.init([source('page'), source('library'), source('away')])
  store.content.reachChanged()
  store.content.setReach(reach)
  actorsHold.set('page', holds('Card'))
  actorsHold.set('library', holds('Button'))
  actorsHold.set('away', new Error('fetch failed'))
})

it('reads only the listed canvas when browsing Community, even on a cold actor', async () => {
  reach.mockReturnValue(['library', 'away'])
  store.getCanvas('page')!.publishedAt = 1
  const listing = await publishedCanvas('page')
  expect(listing?.components?.map((item) => item.id)).toEqual(['Card'])
  expect(reads).toEqual(['page'])
  expect(reach).not.toHaveBeenCalled()
})

it('opens a canvas whose library cannot be read, leaving that library out and asking again next time', async () => {
  reach.mockReturnValue(['library', 'away'])
  await store.loadContent('page')
  expect(store.getComponents('page').map((d) => d.id)).toEqual(['Card'])
  expect(store.componentsIfLoaded('library')?.map((d) => d.id)).toEqual(['Button'])
  /* left out for a reader that can do without it; a direct read of it still fails loudly */
  expect(store.componentsIfLoaded('away')).toBeUndefined()
  expect(() => store.getComponents('away')).toThrow(CanvasContentNotLoadedError)

  /* (that read started one of its own, which fails like the first) */
  await new Promise((resolve) => setTimeout(resolve))

  /* asked again by the next call, and once it answers the canvas's reach is settled */
  actorsHold.set('away', holds('Badge'))
  await store.loadContent('page')
  expect(store.componentsIfLoaded('away')?.map((d) => d.id)).toEqual(['Badge'])
})

it('works nothing out for a canvas that is loaded with its reach, until its reach may have changed', async () => {
  reach.mockReturnValue(['library'])
  await store.loadContent('page')
  expect(reach).toHaveBeenCalledTimes(1)
  /* another canvas is still asleep, so loads are not skipped wholesale */
  for (let i = 0; i < 5; i++) await store.loadContent('page')
  expect(reach).toHaveBeenCalledTimes(1)
  expect(reads).toEqual(['page', 'library'])

  /* it links a component from another canvas: that canvas is read with it from now on */
  reach.mockReturnValue(['library', 'away'])
  actorsHold.set('away', holds('Badge'))
  store.content.reachChanged('page')
  await store.loadContent('page')
  expect(reach).toHaveBeenCalledTimes(2)
  expect(store.contentLoaded('away')).toBe(true)
})

it('fails the load of the canvas itself when its own actor is away', async () => {
  reach.mockReturnValue([])
  await expect(store.loadContent('away')).rejects.toThrow('fetch failed')
  expect(store.contentLoaded('away')).toBe(false)
})

it('reads other canvases for a caller that can do without one, or that cannot', async () => {
  expect(await store.content.loadOthers(['library', 'away', 'gone'], { tolerant: true })).toEqual(new Set(['away']))
  expect(store.contentLoaded('library')).toBe(true)
  await expect(store.content.loadOthers(['away'], { tolerant: false })).rejects.toThrow('fetch failed')
})
