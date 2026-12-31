import type { RowBatch } from '../writes/rowBatch.ts'
import { and, eq, sql } from 'drizzle-orm'
import type { Frame } from '../../../shared/types.ts'
import { fileActorOutline } from '../../canvas/actor/actorBackend.ts'
import { backendOf } from '../../canvas/canvasBackend.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import { createFrameQueue } from '../writes/frameQueue.ts'
import { syncAssetRefs } from '../writes/frameRow.ts'
import { queueFrameWrite } from '../writes/frameWrites.ts'
import { awaited, swallow } from '../writes/lifecycle.ts'

/** Frame rows, saved in the background through the frame queue, and the assets each frame names. */

export const frameQueue = createFrameQueue((frame, mustLand, saves) =>
  backendOf(frame.canvasId).writeFrameRow(frame, mustLand, saves),
)
export const { saveFrameNow, frameWritePending, frameWriteBusy, retryFrameWrite } = frameQueue

/** Save the frame's row, and its HTML where that is kept here. `immediate` skips the debounce. */
export function saveFrame(f: Frame, immediate = false) {
  frameQueue.queueFrameRow(f, immediate)
}

export function saveFramePositions(rows: RowBatch, canvasId: string, moved: readonly Frame[]) {
  if (!moved.length) return
  const values = sql.join(
    moved.map(
      ({ id, x, y, updatedAt }) =>
        sql`(${id}::text, ${x}::double precision, ${y}::double precision, ${updatedAt}::bigint)`,
    ),
    sql`, `,
  )
  rows.inSteps(async (tx) => {
    // A debounced save can land a newer version while the move waits for an earlier commit.
    const stored = await tx.execute(sql`
        with moved(id, x, y, version) as (values ${values}),
        placed as (
          update frames f set x = moved.x, y = moved.y from moved
          where f.canvas_id = ${canvasId} and f.id = moved.id and f.updated_at <= moved.version
          returning f.id
        )
        select id from placed
        union all
        select f.id from frames f join moved on f.id = moved.id
        where f.canvas_id = ${canvasId} and f.updated_at > moved.version
      `)
    if (stored.rows.length !== moved.length) throw new Error('Could not store every frame in the section')
  }, moved)
}

/** Move a frame to another page without touching its html, for a frame
 *  whose canvas is not loaded (store.init's repair of an orphaned frame). */
export function saveFramePage(frameId: string, pageId: string) {
  /* not retried: a retry could land over a later move of it. A repair that failed runs again at
     the next boot. */
  swallow(writeFramePage(frameId, pageId))
}

async function writeFramePage(frameId: string, pageId: string) {
  await db.update(t.frames).set({ pageId }).where(eq(t.frames.id, frameId))
}

/** canvas-actors: a frame's `asset_refs` and `component_refs` worked out from this HTML
 *  (server/canvas/actor/actorRefs.ts, for a frame filed while its HTML was out of memory). Read there as a
 *  property of this module, which knip cannot follow.
 *  @public */
export async function writeAssetRefs(frame: Frame, html: string): Promise<void> {
  const { id, canvasId, updatedAt } = frame
  await awaited(fileActorOutline(frame, html, updatedAt))
  return awaited(
    db.transaction(async (tx) => {
      const [row] = await tx
        .select({ updatedAt: t.frames.updatedAt, pending: t.frames.assetRefsPending })
        .from(t.frames)
        .where(and(eq(t.frames.id, id), eq(t.frames.canvasId, canvasId)))
        .for('update')
      if (row && row.updatedAt > updatedAt) return
      await syncAssetRefs({ id, canvasId }, html, tx)
      if (row?.pending && row.updatedAt === updatedAt)
        await tx.update(t.frames).set({ assetRefsPending: null }).where(eq(t.frames.id, id))
    }),
  )
}

/** A frame rendered again in memory with no write of it (a component it uses changed its
 *  markup, store.rerenderFrame): the assets it shows may have changed with the component. */
export function refreshAssetRefs(frame: Frame) {
  /* not retried: a late retry could put back older ones than the frame's saves wrote since. The
     frame's next save puts a failed one right. */
  void queueFrameWrite(frame.id, frame.canvasId, () => syncAssetRefs(frame, frame.html))
}

/** Saves of these frames still on their debounce are not made: their canvas is deleted, and a
 *  row written after that would be of no canvas. */
export function dropFrameSaves(frames: readonly Pick<Frame, 'id'>[]) {
  for (const { id } of frames) frameQueue.cancel(id)
}

/** Frame rows being deleted, or whose deletion failed (frame id -> its canvas): memory no longer
 *  holds a frame its table still does, so its canvas stays in memory (`canvasWritesPending`). */
export const frameDeletes = new Map<string, string>()

export function deleteFrame(frameId: string, canvasId: string) {
  frameQueue.cancel(frameId)
  /* not retried: a late retry could delete the row of a frame brought back since */
  frameDeletes.set(frameId, canvasId)
  void queueFrameWrite(frameId, canvasId, async () => {
    await db.transaction(async (tx) => {
      await tx.delete(t.frames).where(eq(t.frames.id, frameId))
      await tx.delete(t.assetRefs).where(eq(t.assetRefs.frameId, frameId))
      await tx.delete(t.frameVersions).where(eq(t.frameVersions.frameId, frameId))
    })
    if (frameDeletes.get(frameId) === canvasId) frameDeletes.delete(frameId)
  })
}

/** The canvas a frame is on, from its row: for a route or tool that names a frame of a canvas
 *  that is not in memory (`store.openFrame`). */
export async function frameCanvasId(frameId: string): Promise<string | undefined> {
  const [row] = await db.select({ canvasId: t.frames.canvasId }).from(t.frames).where(eq(t.frames.id, frameId))
  return row?.canvasId
}
