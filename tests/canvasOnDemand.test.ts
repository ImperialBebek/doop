import { expect, it, vi } from 'vitest'

/* Canvases on demand, in the store itself: a lookup of a canvas that is not in memory throws
   rather than answering "no such canvas", and a canvas with no row still answers none. The
   route side is canvasOnDemand.server.test.ts. */

/* the rows of a deleted canvas go when this settles */
const rowsGone = vi.hoisted(() => ({ settled: Promise.resolve() }))
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    readCanvas: async (id) => {
      if (id.startsWith('kept')) return { id, name: 'Kept', createdAt: 1, updatedAt: 1, frames: [] }
      if (id.startsWith('actor'))
        return { id, name: 'On an actor', frameStore: 'actor', createdAt: 1, updatedAt: 1, frames: [] }
      return undefined
    },
    deleteCanvasRows: (rows) => rows.inSteps(() => rowsGone.settled),
  }),
)
vi.mock('../server/db/index.ts', () => ({
  db: { transaction: (work: (tx: object) => Promise<void>) => work({}) },
}))
/* an actor canvas's components and tokens are read from its actor: here, it holds none */
vi.mock('../server/canvas/actor/actorContent.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/canvas/actor/actorContent.ts')>()),
  loadActorContent: async () => ({ components: [], tokens: [], themes: undefined }),
}))

const { queuePageWrite } = await import('../server/canvas/canvasCopies.ts')
const { CanvasNotLoadedError, store } = await import('../server/canvas/store.ts')
const { transaction } = await import('../server/db/writes/journal.ts')
const { deleteCanvas } = await import('../server/canvas/actions/canvases.ts')
const { AccessNotSaved } = await import('../server/workspaces/accessReads.ts')

it('throws on a lookup of a canvas nothing opened, and answers none for one with no row', async () => {
  expect(() => store.getCanvas('kept')).toThrow(CanvasNotLoadedError)

  expect((await store.open('kept'))?.name).toBe('Kept')
  expect(store.getCanvas('kept')?.name).toBe('Kept')

  /* idle: dropped, and a lookup without opening throws again */
  store.evictIdle(1_000, Date.now() + 2_000)
  expect(store.canvasIfLoaded('kept')).toBeUndefined()
  expect(() => store.getCanvas('kept')).toThrow(CanvasNotLoadedError)

  expect(await store.open('missing')).toBeUndefined()
  expect(store.getCanvas('missing')).toBeUndefined()

  /* another canvas's reader reads a dropped one again, and leaves out one with no row */
  expect(await store.content.loadOthers(['kept', 'missing'], { tolerant: false })).toEqual(new Set())
  expect(store.componentsIfLoaded('kept')).toEqual([])
  expect(store.componentsIfLoaded('missing')).toBeUndefined()
})

it('has what is kept for a canvas read for its other readers, although it is in memory already', async () => {
  await store.open('kept-source')
  const load = vi.fn<(canvasId: string) => Promise<void> | undefined>()
  store.content.keepPerCanvas({ load, evict() {} })
  load.mockReturnValueOnce(Promise.reject(new Error('Postgres is away')))
  await expect(store.content.loadOthers(['kept-source'], { tolerant: false })).rejects.toThrow('Postgres is away')
  await store.content.loadOthers(['kept-source'], { tolerant: false })
  expect(load.mock.calls).toEqual([['kept-source'], ['kept-source']])
})

it('drops an idle canvas kept on an actor once its feeder has nothing left to apply', async () => {
  let feeding = true
  store.keepActorCanvasWhile(() => feeding)
  await store.open('actor-idle')
  store.evictIdle(1_000, Date.now() + 2_000)
  expect(store.canvasIfLoaded('actor-idle')).toBeDefined()
  feeding = false
  store.evictIdle(1_000, Date.now() + 2_000)
  expect(store.canvasIfLoaded('actor-idle')).toBeUndefined()
  /* and opening it again reads it back */
  expect((await store.open('actor-idle'))?.frameStore).toBe('actor')
})

it('keeps a canvas while a page of it is being copied', async () => {
  await store.open('kept-copying')
  let finish = () => {}
  const copying = queuePageWrite('kept-copying', () => new Promise<void>((resolve) => (finish = resolve)))
  await Promise.resolve()
  store.evictIdle(1_000, Date.now() + 2_000)
  expect(store.canvasIfLoaded('kept-copying')).toBeDefined()
  finish()
  await copying
  await vi.waitFor(() => {
    store.evictIdle(1_000, Date.now() + 2_000)
    expect(store.canvasIfLoaded('kept-copying')).toBeUndefined()
  })
})

it('does not take in a canvas deleted while an open was reading it', async () => {
  const opening = store.open('kept-deleted')
  transaction(() => store.deleteCanvas('kept-deleted'))
  expect(await opening).toBeUndefined()
  expect(store.getCanvas('kept-deleted')).toBeUndefined()
})

it('answers none for a canvas while its rows are being deleted, and has it back when they are not', async () => {
  const canvas = await store.open('kept-for-now')
  let refuse!: (error: Error) => void
  rowsGone.settled = new Promise((_, reject) => (refuse = reject))
  const refused = deleteCanvas('kept-for-now')
  expect(store.getCanvas('kept-for-now')).toBeUndefined()
  /* its rows are still there to be read */
  expect(await store.open('kept-for-now')).toBeUndefined()
  refuse(new Error('Postgres is away'))
  await expect(refused).rejects.toThrow(AccessNotSaved)
  expect(store.getCanvas('kept-for-now')).toBe(canvas)

  rowsGone.settled = Promise.resolve()
  expect(await deleteCanvas('kept-for-now')).toBe(true)
  expect(store.getCanvas('kept-for-now')).toBeUndefined()
})

it('asks again on the next open for a library it could not read', async () => {
  let unread = new Set(['library'])
  let asked = 0
  store.content.setReach(
    () => [],
    async () => {
      asked++
      return unread
    },
  )
  await store.open('kept-consumer')
  expect(asked).toBe(1)
  /* not settled while the library is missing: the next open asks again */
  unread = new Set()
  await store.open('kept-consumer')
  expect(asked).toBe(2)
  /* settled once read */
  await store.open('kept-consumer')
  expect(asked).toBe(2)
})
