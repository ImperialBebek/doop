import { beforeAll, expect, it, vi } from 'vitest'
import type { ElementComment } from '../shared/types.ts'

/* A request handed back to the person must stay handed back across a
   restart: the database row, not just memory, drops the agent flag. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const actions = await import('../server/canvas/actions.ts')
const { storeRow, transaction } = await import('../server/db/writes/journal.ts')
const { store } = await import('../server/canvas/store.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)
const CANVAS = 'canvas-1'

const save = (comment: ElementComment) =>
  transaction(async () => storeRow(comment.canvasId, (rows) => persist.saveComment(rows, comment)))

beforeAll(async () => {
  actions.wire(
    () => {},
    () => {},
  )
})

it('keeps a handed-back request out of the agent queue after a reload', async () => {
  const request: ElementComment = {
    id: 'q1',
    canvasId: CANVAS,
    pageId: 'p1',
    x: 10,
    y: 10,
    snippet: '',
    from: 'alice',
    fromUserId: 'alice',
    text: `@${DEFAULT_ROLE_ID} make it pop`,
    at: 1,
    forAgent: true,
    targetAgent: AGENT,
    claimedBy: AGENT,
    claimedAt: 2,
  }
  await save(request)
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  /* opened first, as its entry point would: it has no row, so it is no canvas */
  await store.open(CANVAS)
  actions.setComments(CANVAS, [request])
  expect((await actions.handBackComment('q1', AGENT))?.forAgent).toBeUndefined()

  const comments = await persist.readComments(CANVAS)
  const reloaded = comments.find((c) => c.id === 'q1')
  expect(reloaded?.forAgent).toBeUndefined()
  expect(reloaded?.claimedBy).toBeUndefined()
  actions.setComments(CANVAS, comments)
  expect(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).toEqual([])
})

it('reads a canvas’s comments for a caller that never loaded them', async () => {
  vi.spyOn(store, 'getCanvas').mockReturnValue({ id: 'canvas-2', name: 'Cold', createdAt: 0, updatedAt: 0, frames: [] })
  const note: ElementComment = {
    id: 'n1',
    canvasId: 'canvas-2',
    pageId: 'p1',
    x: 1,
    y: 1,
    snippet: '',
    from: 'bo',
    text: 'Hi',
    at: 1,
  }
  await save(note)
  expect((await actions.comments('canvas-2')).map((c) => c.id)).toEqual(['n1'])
  expect((await actions.comment('n1'))?.text).toBe('Hi')
})
