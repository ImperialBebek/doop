import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types.ts'

/*
 * A pooled database: a write sent later, on another connection, can land first. Here the test holds
 * a save or a deletion on its way (`hold`) and lets the others pass it, then lets it go. It is an
 * embedded database, which says what landed.
 */
const pool = vi.hoisted(() => ({ gate: undefined as undefined | ((statement: string) => Promise<void> | undefined) }))

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  const database = await migratedPglite()
  const query = database.query.bind(database) as (statement: string, ...rest: unknown[]) => Promise<never>
  const transaction = database.transaction.bind(database) as (...work: unknown[]) => Promise<never>
  database.query = async (statement: string, ...rest: unknown[]) => {
    await pool.gate?.(statement)
    return query(statement, ...rest)
  }
  database.transaction = async (...work: unknown[]) => {
    await pool.gate?.('transaction')
    return transaction(...work)
  }
  return { db: drizzle(database, { schema }) }
})

const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorCanvasRegistry.ts')

const SAVE = /insert into "frames"/
const DELETION = /^delete from "frames"|^transaction$/

/** Holds the next write that matches, before the database sees it, until it is released or refused. */
function hold(matching: RegExp) {
  let release!: () => void
  let refuse!: (error: Error) => void
  const answer = new Promise<void>((resolve, reject) => {
    release = resolve
    refuse = reject
  })
  const held = new Promise<void>((resolve) => {
    pool.gate = (statement) => {
      if (!matching.test(statement)) return undefined
      pool.gate = undefined
      resolve()
      return answer
    }
  })
  return { held, release, refuse }
}

/** Whatever was sent before this, and is not held, has landed when it resolves: the database takes
 *  one statement at a time. */
async function othersLand() {
  for (let trip = 0; trip < 50; trip++) await db.select({ id: t.frames.id }).from(t.frames)
}

let made = 0
const frameOn = (canvasId: string): Frame => ({
  id: `frame-${++made}`,
  canvasId,
  name: 'Card',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  html: '<img src="/a/photo.png">',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
})

function move(frame: Frame) {
  frame.x += 100
  frame.updatedAt++
  persist.saveFrame(frame, true)
}

const settled = () => persist.settleWrites(() => undefined)

async function rowsOf({ id }: Frame) {
  const frames = await db.select({ name: t.frames.name, x: t.frames.x }).from(t.frames).where(eq(t.frames.id, id))
  const refs = await db.select().from(t.assetRefs).where(eq(t.assetRefs.frameId, id))
  const versions = await db.select().from(t.frameVersions).where(eq(t.frameVersions.frameId, id))
  return { frames, refs: refs.length, versions: versions.length }
}
const NONE = { frames: [], refs: 0, versions: 0 }

beforeEach(() => {
  pool.gate = undefined
})

describe.each(['postgres', 'actor'])('a frame of a canvas kept in %s', (store) => {
  const canvasId = `canvas-${store}`
  beforeEach(() => setActorCanvas(canvasId, store === 'actor'))

  it('stays deleted when a save of it was on its way', async () => {
    const frame = frameOn(canvasId)
    persist.saveFrame(frame, true)
    persist.saveFrameVersion({
      ...frame,
      id: `version-${frame.id}`,
      frameId: frame.id,
      savedAt: 1,
      savedBy: 'Ada',
      htmlBytes: 1,
    })
    await settled()
    expect(await rowsOf(frame)).toEqual({ frames: [{ name: 'Card', x: 0 }], refs: 1, versions: 1 })

    const save = hold(SAVE)
    move(frame)
    await save.held
    persist.deleteFrame(frame.id, canvasId)
    await othersLand()
    save.release()
    await settled()

    expect(await rowsOf(frame)).toEqual(NONE)
  })

  it('stays deleted when it was only just made', async () => {
    const frame = frameOn(canvasId)
    const save = hold(SAVE)
    persist.saveFrame(frame, true)
    await save.held
    persist.deleteFrame(frame.id, canvasId)
    await othersLand()
    save.release()
    await settled()
    expect(await rowsOf(frame)).toEqual(NONE)
  })

  it('leaves no row when its whole canvas is deleted with a save on its way', async () => {
    const frame = frameOn(`${canvasId}-deleted`)
    setActorCanvas(frame.canvasId, store === 'actor')
    const save = hold(SAVE)
    persist.saveFrame(frame, true)
    await save.held
    persist.dropFrameSaves([frame])
    persist.deleteCanvas(frame.canvasId, false)
    await othersLand()
    save.release()
    await settled()
    expect(await rowsOf(frame)).toEqual(NONE)
  })
})

it('stays deleted when the save on its way fails, which is not made again', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  const frame = frameOn('canvas')
  persist.saveFrame(frame, true)
  await settled()
  const save = hold(SAVE)
  move(frame)
  await save.held
  persist.deleteFrame(frame.id, frame.canvasId)
  save.refuse(new Error('refused'))
  await settled()
  persist.retryFrameWrite(frame)
  await settled()
  expect(await rowsOf(frame)).toEqual(NONE)
  logged.mockRestore()
})

it('keeps a frame made again under its id while the deletion was on its way', async () => {
  const frame = frameOn('canvas')
  persist.saveFrame(frame, true)
  await settled()
  const deletion = hold(DELETION)
  persist.deleteFrame(frame.id, frame.canvasId)
  await deletion.held
  persist.saveFrame({ ...frame, name: 'Back' }, true)
  await othersLand()
  deletion.release()
  await settled()
  expect(await rowsOf(frame)).toEqual({ frames: [{ name: 'Back', x: 0 }], refs: 1, versions: 0 })
})

it('stores the newer of two saves when the older one is slow', async () => {
  const frame = frameOn('canvas')
  const older = hold(SAVE)
  persist.saveFrame(frame, true)
  await older.held
  move(frame)
  await othersLand()
  older.release()
  await settled()
  expect((await rowsOf(frame)).frames).toEqual([{ name: 'Card', x: 100 }])
})

/* last: a module that has shut down stays so */
it('is deleted before the server shuts down, after the save on its way', async () => {
  const frame = frameOn('canvas')
  const save = hold(SAVE)
  persist.saveFrame(frame, true)
  await save.held
  persist.deleteFrame(frame.id, frame.canvasId)
  const down = persist.flush(() => undefined)
  await othersLand()
  save.release()
  await down
  expect(await rowsOf(frame)).toEqual(NONE)
})
