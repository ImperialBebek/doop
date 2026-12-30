import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ActorSeed, SeedResult } from '../actors/actor.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Canvas } from '../shared/types.ts'

/* Which backend keeps a canvas's design (server/canvas/canvasBackend.ts), where the canvas and the server's
   list of actor canvases do not say the same: while a canvas is being made, copied, or deleted without
   ever having been read. Real rows, and an actor that is played. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
const actor = vi.hoisted(() => ({
  seed: vi.fn<(seed: ActorSeed) => Promise<SeedResult>>(),
  destroy: vi.fn<() => Promise<void>>(),
  /* never answered: nothing here follows an actor */
  accessVersion: () => new Promise<number>(() => {}),
}))
vi.mock('../server/canvas/actor/actorClient.ts', () => ({ actors: { CanvasActor: { get: () => actor } } }))

vi.stubEnv('DURABLE_ACTORS_CONTROL_PLANE_URL', 'http://actors.test')
const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { featureFlags } = await import('../server/accounts/featureFlags.ts')
const { store } = await import('../server/canvas/store.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { storeRow, transaction } = await import('../server/db/writes/journal.ts')
const { backendNamed, backendOf } = await import('../server/canvas/canvasBackend.ts')
const { actorBackend } = await import('../server/canvas/actor/actorBackend.ts')
const { postgresBackend } = await import('../server/canvas/postgresBackend.ts')

/* with an actor runtime configured, every canvas made here goes on an actor */
vi.spyOn(featureFlags, 'has').mockReturnValue(true)

beforeEach(() => {
  actor.seed.mockReset().mockResolvedValue({ revision: 1 })
  actor.destroy.mockReset().mockResolvedValue(undefined)
})

const button = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  template: '<button data-doop-part="root">Buy</button>',
}
const ink = { name: 'ink', type: 'color' as const, value: '#111111', order: 0, updatedAt: 1, updatedBy: 'Ada' }

/** What Postgres holds of a canvas's design. */
async function rows(canvasId: string) {
  const of = { canvas: t.canvases.id, frames: t.frames.canvasId, components: t.components.canvasId }
  const [canvas] = await db.select().from(t.canvases).where(eq(of.canvas, canvasId))
  const frames = await db.select({ html: t.frames.html }).from(t.frames).where(eq(of.frames, canvasId))
  const components = await db.select().from(t.components).where(eq(of.components, canvasId))
  const tokens = await db.select().from(t.designTokens).where(eq(t.designTokens.canvasId, canvasId))
  return {
    frameStore: canvas?.frameStore,
    frames: frames.map((frame) => frame.html),
    components: components.map((component) => component.template),
    tokens: tokens.length,
  }
}

const createFrame = (canvasId: string) =>
  runCanvasWrite(canvasId, {
    type: 'create-frame',
    input: { name: 'Early', html: '<p>early</p>' },
    actor: { name: 'Ada', kind: 'user', color: '#111' },
  })

it('gives a new canvas to its actor when the operation that makes it commits, not before', async () => {
  const canvas = await transaction(async () => {
    const made = await store.createStoredCanvas('New', 'owner')
    /* its row says so already, and nothing may be written to it on either side */
    expect(await rows(made.id)).toMatchObject({ frameStore: 'actor' })
    expect(backendNamed(made.frameStore)).toBe(actorBackend)
    expect(backendOf(made.id)).toBe(postgresBackend)
    await expect(createFrame(made.id)).rejects.toThrow('write it once the operation that made it commits')
    return made
  })
  expect(backendOf(canvas.id)).toBe(actorBackend)
  persist.saveComponent(canvas.id, button, true)
  await transaction(async () => storeRow(canvas.id, (rows) => persist.saveToken(rows, canvas.id, ink)))
  await persist.settleWrites(() => undefined)
  expect(await rows(canvas.id)).toEqual({ frameStore: 'actor', frames: [], components: [''], tokens: 0 })
  persist.deleteComponent(canvas.id, button.id)
  await persist.settleWrites(() => undefined)
  expect((await rows(canvas.id)).components).toEqual([])
})

it('never gives an actor a new canvas whose operation is undone', async () => {
  let id = ''
  const undone = transaction(async () => {
    id = store.createCanvas('Undone', 'owner').id
    await Promise.resolve()
    throw new Error('undone')
  })
  await expect(undone).rejects.toThrow('undone')
  expect(backendOf(id)).toBe(postgresBackend)
  expect(store.canvases.has(id)).toBe(false)
})

function copy(id: string, frameStore?: 'actor'): Canvas {
  const at = { x: 0, y: 0, width: 10, height: 10, createdAt: 1, updatedAt: 1, updatedBy: 'Ada' }
  return {
    id,
    name: 'Copy',
    createdAt: 1,
    updatedAt: 1,
    frames: [{ id: `${id}-frame`, canvasId: id, name: 'Home', html: '<p>home</p>', ...at }],
    components: [button],
    tokens: [ink],
    ...(frameStore ? { frameStore } : {}),
  }
}

it('stores a copy where the copy says it lives, which no list of canvases knows yet', async () => {
  expect(await persist.saveCanvasCopy(copy('plain'))).toBeUndefined()
  expect(await rows('plain')).toEqual({
    frameStore: null,
    frames: ['<p>home</p>'],
    components: [button.template],
    tokens: 1,
  })
  expect(actor.seed).not.toHaveBeenCalled()

  expect(backendOf('on-actor')).toBe(postgresBackend)
  expect(await persist.saveCanvasCopy(copy('on-actor', 'actor'))).toMatchObject({ revision: 1 })
  expect(await rows('on-actor')).toEqual({ frameStore: 'actor', frames: [''], components: [''], tokens: 0 })
  const [seed] = actor.seed.mock.calls[0]!
  expect(seed.frames.map((frame) => frame.html)).toEqual(['<p>home</p>'])
  expect([seed.components.length, seed.tokens.length]).toEqual([1, 1])
})

it('leaves no actor behind a copy that failed, and one that refused the copy alone', async () => {
  actor.seed.mockRejectedValueOnce(new Error('away'))
  await expect(persist.saveCanvasCopy(copy('unseeded', 'actor'))).rejects.toThrow('away')
  expect(actor.destroy).toHaveBeenCalledTimes(1)

  /* its rows are refused: there is a canvas of that id */
  await persist.saveCanvasCopy(copy('taken'))
  await expect(persist.saveCanvasCopy(copy('taken', 'actor'))).rejects.toThrow()
  expect(actor.destroy).toHaveBeenCalledTimes(2)

  actor.seed.mockResolvedValueOnce({ revision: 0, refused: 'not-empty' })
  await expect(persist.saveCanvasCopy(copy('held', 'actor'))).rejects.toThrow('already holds a canvas')
  expect(actor.destroy).toHaveBeenCalledTimes(2)
  expect((await rows('held')).frameStore).toBeUndefined()
})

it('clears the actor of a canvas this process never read, noted until the actor confirms', async () => {
  const notes = () => db.select({ canvasId: t.actorCleanups.canvasId }).from(t.actorCleanups)
  await db.insert(t.canvases).values([
    { id: 'theirs', name: 'Theirs', ownerId: 'ada', frameStore: 'actor', createdAt: 1, updatedAt: 1 },
    { id: 'plain-theirs', name: 'Theirs', ownerId: 'ada', createdAt: 1, updatedAt: 1 },
  ])
  const plain = await persist.deleteCanvasRowOnlyFor('plain-theirs', 'ada')
  persist.deleteCanvas('plain-theirs', plain!.onActor)
  await persist.settleWrites(() => undefined)
  expect(await notes()).toEqual([])
  expect(actor.destroy).not.toHaveBeenCalled()

  let confirm!: () => void
  actor.destroy.mockReturnValueOnce(new Promise((resolve) => (confirm = resolve)))
  const deleted = await persist.deleteCanvasRowOnlyFor('theirs', 'ada')
  /* with the row's deletion, before the actor is asked anything */
  expect(await notes()).toEqual([{ canvasId: 'theirs' }])
  expect(backendOf('theirs')).toBe(postgresBackend)
  persist.deleteCanvas('theirs', deleted!.onActor)
  await persist.settleWrites(() => undefined)
  expect(actor.destroy).toHaveBeenCalledTimes(1)
  expect(await notes()).toEqual([{ canvasId: 'theirs' }])
  confirm()
  await vi.waitFor(async () => expect(await notes()).toEqual([]))
})
