import type { PGlite } from '@electric-sql/pglite'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/* The statement an operation's rows are stored in, on an embedded Postgres with every migration applied. */
const database = vi.hoisted(() => ({ client: undefined as unknown as PGlite }))

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  database.client = await migratedPglite()
  return { db: drizzle(database.client, { schema }) }
})

const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const { db } = await import('../server/db/index.ts')
const { recordUndo, storeRow, transaction } = await import('../server/db/writes/journal.ts')
const { pendingFrameWrites, queueFrameWrite } = await import('../server/db/writes/frameWrites.ts')
const { listGuidelineVersions, saveGuidelineVersion, saveFrameNow, saveFramePositions, deleteFrame } =
  await import('../server/db/persist.ts')
const t = await import('../server/db/schema.ts')

const line = (id: string, message = id) => ({
  id,
  canvasId: 'c1',
  actorName: 'Ada',
  actorKind: 'user',
  actorColor: '#111111',
  message,
  at: 1,
})
const token = (name: string, value: string) => ({
  canvasId: 'c1',
  name,
  type: 'color',
  value,
  themes: { dark: '#000000' },
  order: 0,
  updatedAt: 1,
  updatedBy: 'Ada',
})
const messages = async () => (await db.select().from(t.activity).orderBy(t.activity.id)).map((row) => row.message)
const values = async () =>
  Object.fromEntries((await db.select().from(t.designTokens)).map((row) => [row.name, row.value]))
/** no bigint */
const REFUSED = { at: 1.5 }

beforeEach(async () => {
  await db.delete(t.activity)
  await db.delete(t.designTokens)
})

afterEach(() => vi.restoreAllMocks())

it('stores rows of several tables, and of a joint key, in one statement', async () => {
  const sent = vi.spyOn(database.client, 'query')
  const rows = new RowBatch()
  rows.put(t.activity, line('a1'))
  rows.put(t.activity, line('a2'))
  rows.put(t.designTokens, token('--ink', '#111111'), ['value'])
  rows.put(t.designTokens, token('--paper', '#ffffff'), ['value'])
  expect(rows.empty).toBe(false)
  await rows.store()

  expect(sent).toHaveBeenCalledOnce()
  expect(await messages()).toEqual(['a1', 'a2'])
  expect(await values()).toEqual({ '--ink': '#111111', '--paper': '#ffffff' })
})

it('stores nothing of a batch one of whose rows is refused', async () => {
  const rows = new RowBatch()
  rows.put(t.designTokens, token('--ink', '#111111'), ['value'])
  rows.put(t.activity, { ...line('a1'), ...REFUSED })
  const sent = vi.spyOn(database.client, 'query')
  await expect(rows.store()).rejects.toThrow()

  expect(sent).toHaveBeenCalledOnce()
  expect(await messages()).toEqual([])
  expect(await values()).toEqual({})
})

it('sends a batch once more when no answer came, whether it had landed or not', async () => {
  const send = database.client.query.bind(database.client)
  const cut = new Error('Connection terminated unexpectedly')
  const sent = vi.spyOn(database.client, 'query')
  for (const [id, landed] of [
    ['a1', false],
    ['a2', true],
  ] as const) {
    sent.mockImplementationOnce(async (...statement) => {
      if (landed) await send(...statement)
      throw cut
    })
    const rows = new RowBatch()
    rows.put(t.activity, line(id))
    await rows.store()
  }
  expect(await messages()).toEqual(['a1', 'a2'])

  sent.mockRejectedValue(cut)
  const lost = new RowBatch()
  lost.put(t.activity, line('a3'))
  sent.mockClear()
  await expect(lost.store()).rejects.toMatchObject({ cause: cut })
  expect(sent).toHaveBeenCalledTimes(2)
})

it('keeps the 50 newest versions of a style guide, also when the last one is sent twice', async () => {
  const save = async (at: number, times = 1) => {
    const rows = new RowBatch()
    saveGuidelineVersion(rows, 'c1', 'voice', `# ${at}`, 'Ada', at)
    for (let time = 0; time < times; time++) await rows.store()
  }
  const kept = async () => (await listGuidelineVersions('c1', 'voice')).map(({ savedAt }) => savedAt)
  for (let at = 1; at <= 51; at++) await save(at)
  expect(await kept()).toEqual(Array.from({ length: 50 }, (_, index) => 51 - index))
  await save(52, 2)
  expect(await kept()).toEqual(Array.from({ length: 50 }, (_, index) => 52 - index))
})

it('stores text as Postgres can hold it: without U+0000, half an emoji as U+FFFD, in jsonb too', async () => {
  const [bad, held] = ['caf\0é \ud83d', 'café \ufffd']
  const rows = new RowBatch()
  rows.put(t.activity, line('a1', bad))
  rows.put(t.designTokens, { ...token(`--${bad}`, bad), themes: { dark: bad } }, ['value'])
  rows.put(t.designTokens, token('--gone', '#111111'), ['value'])
  await rows.store()
  expect(await messages()).toEqual([held])
  const [stored] = await db.select().from(t.designTokens).orderBy(t.designTokens.name)
  expect(stored).toMatchObject({ name: `--${held}`, value: held, themes: { dark: held } })

  const drops = new RowBatch()
  drops.drop(t.designTokens, { canvasId: 'c1', name: `--${bad}` })
  await drops.store()
  expect(await values()).toEqual({ '--gone': '#111111' })
})

it('writes a row changed twice once, as it was last, a delete included', async () => {
  const first = new RowBatch()
  first.put(t.designTokens, token('--gone', '#000000'), ['value'])
  first.put(t.designTokens, token('--ink', '#111111'), ['value'])
  await first.store()

  const rows = new RowBatch()
  rows.put(t.designTokens, token('--ink', '#222222'), ['value'])
  rows.put(t.designTokens, token('--ink', '#333333'), ['value'])
  rows.drop(t.designTokens, { canvasId: 'c1', name: '--gone' })
  rows.put(t.designTokens, token('--back', '#444444'), ['value'])
  rows.drop(t.designTokens, { canvasId: 'c1', name: '--back' })
  rows.drop(t.designTokens, { canvasId: 'c1', name: '--again' })
  rows.put(t.designTokens, token('--again', '#555555'), ['value'])
  await rows.store()

  expect(await values()).toEqual({ '--ink': '#333333', '--again': '#555555' })
})

it('takes only the columns named from a row that is there, and leaves it alone when none are', async () => {
  const first = new RowBatch()
  first.put(t.designTokens, token('--ink', '#111111'), ['value'])
  first.put(t.activity, line('a1', 'as it was said'))
  await first.store()

  const rows = new RowBatch()
  rows.put(t.designTokens, { ...token('--ink', '#222222'), type: 'text' }, ['value'])
  rows.put(t.activity, line('a1', 'said again'))
  await rows.store()

  const [stored] = await db.select().from(t.designTokens).where(eq(t.designTokens.name, '--ink'))
  expect(stored).toMatchObject({ value: '#222222', type: 'color', themes: { dark: '#000000' } })
  expect(await messages()).toEqual(['as it was said'])
})

it('stores a row as it was when it was put, whatever happens to it before the statement is sent', async () => {
  const row = token('--ink', '#111111')
  const rows = new RowBatch()
  rows.put(t.designTokens, row, ['value', 'themes'])
  row.value = '#222222'
  row.themes.dark = '#eeeeee'
  await rows.store()

  const [stored] = await db.select().from(t.designTokens)
  expect(stored).toMatchObject({ value: '#111111', themes: { dark: '#000000' } })
})

it('holds the largest operation there is: every token a canvas can have, deleted and written', async () => {
  const { MAX_TOKENS } = await import('../shared/designTokens.ts')
  const all = (from: number) => Array.from({ length: MAX_TOKENS }, (_, n) => token(`--t-${from + n}`, `#${from + n}`))
  const first = new RowBatch()
  for (const row of all(0)) first.put(t.designTokens, row, ['value'])
  await first.store()

  const rows = new RowBatch()
  for (const { canvasId, name } of all(0)) rows.drop(t.designTokens, { canvasId, name })
  for (const row of all(MAX_TOKENS)) rows.put(t.designTokens, row, ['value'])
  await rows.store()

  const names = Object.keys(await values())
  expect(names).toHaveLength(MAX_TOKENS)
  expect(names).toContain(`--t-${MAX_TOKENS}`)
})

it('stores what goes in steps before the rest, and neither when one is refused', async () => {
  const first = new RowBatch()
  first.put(t.activity, line('a1'))
  await first.store()

  const replacing = (message: string, more = {}) => {
    const rows = new RowBatch()
    rows.put(t.activity, { ...line('a1', message), ...more })
    rows.inSteps(async (tx) => {
      await tx.delete(t.activity).where(eq(t.activity.id, 'a1'))
    })
    return rows
  }
  await expect(replacing('no bigint', REFUSED).store()).rejects.toThrow()
  expect(await messages()).toEqual(['a1'])
  await replacing('made again').store()
  expect(await messages()).toEqual(['made again'])
})

const member = (id: string) => ({
  id,
  canvasId: 'c1',
  name: id,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: 'original',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
})

it('keeps a newer frame save that landed ahead of its section move, but refuses a missing member', async () => {
  const frame = member('newer')
  const rows = new RowBatch()
  saveFramePositions(rows, frame.canvasId, [frame])
  await saveFrameNow({ ...frame, x: 20, html: 'later', updatedAt: 2 })
  await rows.store()
  const [stored] = await db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  expect(stored).toMatchObject({ x: 20, html: 'later' })

  await db.delete(t.frames).where(eq(t.frames.id, frame.id))
  await expect(rows.store()).rejects.toThrow('Could not store every frame')
})

it('orders a move after a pending save on one member and before a delete on another', async () => {
  const first = member('queued')
  const second = member('deleted')
  await saveFrameNow(second)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const holding = queueFrameWrite(first.id, first.canvasId, () => gate)
  const saving = saveFrameNow(first)
  const rows = new RowBatch()
  saveFramePositions(rows, first.canvasId, [
    { ...first, x: 40 },
    { ...second, x: 50 },
  ])
  const moving = rows.store()
  deleteFrame(second.id, second.canvasId)
  release()
  await Promise.all([holding, saving, moving, pendingFrameWrites((id) => id === second.id)])
  const [stored] = await db.select().from(t.frames).where(eq(t.frames.id, first.id))
  expect(stored).toMatchObject({ x: 40, html: first.html })
  expect(await db.select().from(t.frames).where(eq(t.frames.id, second.id))).toEqual([])
})

it('stores a waiting HTML save at the restored position after a refused section move', async () => {
  const frame = member('refused')
  await saveFrameNow(frame)
  let placing!: () => void
  const started = new Promise<void>((resolve) => (placing = resolve))
  const move = transaction(async () => {
    frame.x = 10
    recordUndo(() => (frame.x = 0))
    storeRow(frame.canvasId, (rows) => {
      saveFramePositions(rows, frame.canvasId, [frame])
      rows.inSteps(async () => placing())
      rows.put(t.activity, { ...line('bad'), ...REFUSED })
    })
  })
  await started
  frame.html = 'edited'
  await Promise.all([expect(move).rejects.toThrow(), saveFrameNow(frame)])
  const [stored] = await db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  expect(stored).toMatchObject({ x: 0, html: 'edited' })
})

it('is nothing to send while no row was put', async () => {
  const sent = vi.spyOn(database.client, 'query')
  const rows = new RowBatch()
  expect(rows.empty).toBe(true)
  await rows.store()
  expect(sent).not.toHaveBeenCalled()
})
