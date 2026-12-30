import { and, eq, inArray, isNull, ne, notExists } from 'drizzle-orm'
import { backendNamed, backendOf } from '../../canvas/canvasBackend.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { forgetOwed, inCanvasOrder } from '../writes/commitQueue.ts'
import { pendingComponentWrites } from '../writes/componentQueue.ts'
import { forgetRevisionsFiled } from '../writes/componentRows.ts'
import { swallow } from '../writes/lifecycle.ts'
import type { RowBatch } from '../writes/rowBatch.ts'
import { pendingVersionWrites } from '../writes/versionQueue.ts'
import { frameQueue } from './frames.ts'

/** Deleting a canvas with every row it has, and what deleting an account asks of the canvases. */

/** Delete a canvas's row with its invites and everything else it has in the database. */
export function deleteCanvasRows(rows: RowBatch, canvasId: string) {
  rows.inSteps((tx) => deleteRowsOf(tx, canvasId))
}

/** The tables with rows of a canvas, but its frames' and those a foreign key deletes with it (its GitHub
 *  connections and sync keys, for two). A table that can have a foreign key to the canvas has no line here. */
const CANVAS_TABLES = [
  t.frameVersions,
  t.propertyEdits,
  t.components,
  t.componentRevisions,
  t.storybookSources,
  t.libraryComponents,
  t.designTokens,
  t.guidelines,
  t.guidelineVersions,
  t.tasks,
  t.feedback,
  t.comments,
  t.activity,
  t.decisions,
  t.memoryProposals,
  // Legacy pin snapshots stay private until their canvas is deleted.
  t.memoryReferences,
  t.canvasMembers,
]

/* in the order other transactions take these rows (the canvas's own first, a frame's before its
   refs, a component's before its revisions), so that none waits on this one while it waits on them */
async function deleteRowsOf(writer: Pick<Db, 'delete'>, canvasId: string): Promise<void> {
  await writer.delete(t.canvases).where(eq(t.canvases.id, canvasId))
  const frames = await writer.delete(t.frames).where(eq(t.frames.canvasId, canvasId)).returning({ id: t.frames.id })
  if (frames.length)
    await writer.delete(t.assetRefs).where(
      inArray(
        t.assetRefs.frameId,
        frames.map((frame) => frame.id),
      ),
    )
  for (const table of CANVAS_TABLES) await writer.delete(table).where(eq(table.canvasId, canvasId))
}

/** Account deletion: the canvases only this person can reach, as the rows say: they own it, it is
 *  in no workspace and nobody else is invited. */
export async function readCanvasesOnlyFor(userId: string): Promise<string[]> {
  const othersInvited = db
    .select({ canvasId: t.canvasMembers.canvasId })
    .from(t.canvasMembers)
    .where(and(eq(t.canvasMembers.canvasId, t.canvases.id), ne(t.canvasMembers.userId, userId)))
  const rows = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(and(eq(t.canvases.ownerId, userId), isNull(t.canvases.workspaceId), notExists(othersInvited)))
  return rows.map((row) => row.id)
}

/** Account deletion: delete the canvas and every row it has, only while it is still theirs alone (as
 *  `readCanvasesOnlyFor` found it): a move into a workspace or an invite made meanwhile keeps it.
 *  Undefined when it kept it; `onActor` when the row kept its frames or content on its actor, whose
 *  cleanup is noted in the same transaction (finished by `deleteCanvas`, or by the next boot). */
export function deleteCanvasRowOnlyFor(canvasId: string, userId: string): Promise<{ onActor: boolean } | undefined> {
  return inCanvasOrder([canvasId], () =>
    db.transaction(async (tx) => {
      const othersInvited = tx
        .select({ canvasId: t.canvasMembers.canvasId })
        .from(t.canvasMembers)
        .where(and(eq(t.canvasMembers.canvasId, t.canvases.id), ne(t.canvasMembers.userId, userId)))
      const [row] = await tx
        .delete(t.canvases)
        .where(
          and(
            eq(t.canvases.id, canvasId),
            eq(t.canvases.ownerId, userId),
            isNull(t.canvases.workspaceId),
            notExists(othersInvited),
          ),
        )
        .returning({ frameStore: t.canvases.frameStore })
      if (!row) return undefined
      await deleteRowsOf(tx, canvasId)
      await backendNamed(row.frameStore).noteDeletion(tx, canvasId)
      return { onActor: row.frameStore === 'actor' }
    }),
  )
}

/** What is left of a canvas whose rows were deleted (`deleteCanvasRows`): its design, where that is
 *  kept elsewhere, and what a write already on its way has put back since. `onActor`: what
 *  `deleteCanvasRowOnlyFor` answered, for a canvas this process never read. */
export function deleteCanvas(canvasId: string, onActor?: boolean) {
  const backend = onActor === undefined ? backendOf(canvasId) : backendNamed(onActor ? 'actor' : null)
  const kept = backend.deleteDesign(canvasId)
  /* a debounced row write must not put a frame of the deleted canvas back */
  for (const frameId of kept) frameQueue.cancel(frameId)
  /* by ID too: a canvas from before its frames had rows here has none to find them by */
  if (kept.length) swallow(db.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, kept)))
  swallow(sweepCanvas(canvasId))
}

async function sweepCanvas(canvasId: string) {
  await Promise.all([pendingComponentWrites(canvasId), pendingVersionWrites((_, of) => of === canvasId)])
  await inCanvasOrder([canvasId], () => {
    forgetOwed(canvasId)
    return db.transaction((tx) => deleteRowsOf(tx, canvasId))
  })
  forgetRevisionsFiled(canvasId)
}
