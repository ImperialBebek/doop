import { describe, expect, it, vi } from 'vitest'
import { inArray } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { readCanvas, saveFrameNow } from '../server/db/persist.ts'
import { moveCanvasToPostgres } from '../server/canvas/canvasMoves.ts'
import { copyPage, duplicateCanvas } from '../server/canvas/canvasCopies.ts'
import { store } from '../server/canvas/store.ts'
import { canvasPages } from '../shared/pages.ts'
import type { Frame, FrameApproval } from '../shared/types.ts'
import { frameRowOf, insertFrameRow } from '../actors/actor-db/rows.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'

/**
 * Every path that writes a frame's row stores its fields the same way (shared/frameFields.ts
 * `frameRowFields`): a frame shown, unlocked and unturned, written as `hidden: false`,
 * `locked: false` and `rotation: 0`, is stored as null in each, and its sign-off is kept
 * wherever the frame carries one. Rows from before that rule, which may hold `false` and a
 * turn of 0, read back as the same frame.
 */

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

/* the way back from an actor reads the canvas's frames and content from it: here, the frame under test
   and no content */
const actorFrames = vi.hoisted(() => [] as unknown[])
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: {
    CanvasActor: {
      get: () => ({
        revokeAccess: async () => {},
        content: async () => ({ components: [], revisions: [], tokens: [], settings: {} }),
        index: async () => ({
          frames: (actorFrames as { id: string; updatedAt: number; html: string }[]).map((frame) => ({
            id: frame.id,
            updatedAt: frame.updatedAt,
            htmlLength: frame.html.length,
          })),
        }),
        frames: async (ids: string[]) => (actorFrames as { id: string }[]).filter((frame) => ids.includes(frame.id)),
      }),
    },
  },
}))

const APPROVAL: FrameApproval = {
  status: 'ready_for_dev',
  approvedBy: 'Reviewer',
  approvedByUserId: 'user-reviewer',
  approvedAt: 2,
  approvedFrameUpdatedAt: 1,
}

/** The fields under test as a person or agent can leave them: off, unturned, signed off. */
const DRIFTING = { hidden: false, locked: false, demo: false, rotation: 0, approval: APPROVAL }

/** The stored columns that the copies used to disagree on, as their rows hold them. */
async function storedColumns(ids: string[]) {
  const rows = await db
    .select({
      id: t.frames.id,
      hidden: t.frames.hidden,
      locked: t.frames.locked,
      demo: t.frames.demo,
      rotation: t.frames.rotation,
      approval: t.frames.approval,
    })
    .from(t.frames)
    .where(inArray(t.frames.id, ids))
  return rows.map(({ id: _id, ...columns }) => columns)
}

/** A frame on a canvas of its own, with the drifting fields set on it in memory. */
function sourceFrame(name: string): Frame {
  const canvas = store.createCanvas(name, 'owner')
  const frame = store.createFrame(canvas.id, { name, html: '<p>hi</p>' }, 'owner')!
  Object.assign(frame, DRIFTING)
  return frame
}

const CANONICAL = { hidden: null, locked: null, demo: null, rotation: null }

describe('frame rows', () => {
  const table: Record<string, unknown>[] = []
  const note = async (path: string, ids: string[]) => {
    const rows = await storedColumns(ids)
    expect(rows.length, path).toBe(ids.length)
    for (const row of rows) table.push({ path, ...row, approval: row.approval?.status ?? null })
    return rows
  }

  it('a live save stores unset fields as null and keeps the sign-off', async () => {
    const frame = sourceFrame('live')
    await saveFrameNow(frame)
    expect(await note('live save (saveFrameNow)', [frame.id])).toEqual([{ ...CANONICAL, approval: APPROVAL }])
  })

  it('a copied canvas stores its frames the same way, its sign-off cleared by the store', async () => {
    const frame = sourceFrame('canvas copy')
    const copy = (await duplicateCanvas(frame.canvasId, 'owner', 'owner'))!
    expect(await note('canvas copy (saveCanvasCopy)', [copy.frames[0]!.id])).toEqual([{ ...CANONICAL, approval: null }])
  })

  it('a copied page stores its frames the same way, its sign-off cleared by the store', async () => {
    const frame = sourceFrame('page copy')
    const canvas = store.getCanvas(frame.canvasId)!
    const copy = (await copyPage(canvas.id, canvasPages(canvas)[0]!.id, 'owner'))!
    expect(
      await note(
        'page copy (savePageCopy)',
        copy.frames.map((f) => f.id),
      ),
    ).toEqual([{ ...CANONICAL, approval: null }])
  })

  it('moving a canvas back from its actor stores its frames the same way, sign-off kept', async () => {
    const frame = { ...sourceFrame('move back'), id: 'moved-back-frame', html: '<p>hi</p>' }
    actorFrames.splice(0, actorFrames.length, frame)
    await moveCanvasToPostgres(frame.canvasId)
    expect(await note('move back (canvasMoves)', [frame.id])).toEqual([{ ...CANONICAL, approval: APPROVAL }])
  })

  it.skipIf(!!sqliteUnavailable)("a canvas actor's own rows store them the same way", () => {
    const sqlite = actorDatabase()
    const frame = { ...sourceFrame('actor'), html: '<p>hi</p>' }
    insertFrameRow(sqlite, { ...frameRowOf(frame), html: frame.html })
    const [row] = sqlite.exec<Record<string, unknown>>(
      'select hidden, locked, demo, rotation, approval from frames where id = ?',
      frame.id,
    )
    expect(row).toEqual({ ...CANONICAL, approval: JSON.stringify(APPROVAL) })
    table.push({ path: 'actor SQLite (frameRowOf / toRow)', ...row, approval: APPROVAL.status })
  })

  it('reads rows from before the rule, false and a turn of 0, as the same frame', async () => {
    const at = { canvasId: 'legacy', name: 'f', x: 0, y: 0, width: 10, height: 10, html: '' }
    const times = { createdAt: 1, updatedAt: 1, updatedBy: 'owner' }
    await db.insert(t.frames).values([
      { ...at, ...times, id: 'legacy-false', hidden: false, locked: false, demo: false, rotation: 0 },
      { ...at, ...times, id: 'legacy-null', hidden: null, locked: null, demo: null, rotation: null },
      { ...at, ...times, id: 'legacy-set', hidden: true, locked: true, rotation: 45, approval: APPROVAL },
    ])
    await db.insert(t.canvases).values({ id: 'legacy', name: 'legacy', createdAt: 1, updatedAt: 1 })
    const { frames } = (await readCanvas('legacy'))!
    const fields = (id: string) => {
      const { hidden, locked, demo, rotation, approval } = frames.find((frame) => frame.id === id)!
      return { hidden, locked, demo, rotation, approval }
    }
    const unset = { hidden: undefined, locked: undefined, demo: undefined, rotation: undefined, approval: undefined }
    expect(fields('legacy-false')).toEqual(unset)
    expect(fields('legacy-null')).toEqual(unset)
    expect(fields('legacy-set')).toEqual({ ...unset, hidden: true, locked: true, rotation: 45, approval: APPROVAL })
    console.table(table)
  })
})
