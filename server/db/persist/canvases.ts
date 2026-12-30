import { and, eq, isNull } from 'drizzle-orm'
import { type LinkAccess, storedLinkAccess } from '../../../shared/canvasRole.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { backendNamed, backendOf } from '../../canvas/canvasBackend.ts'
import type { StoredCopies } from '../../canvas/frames/frameCopies.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { canvasColumns, insertColumns, insertCopiedFrames, pendingActorRevoke } from '../writes/canvasRow.ts'
import { inCanvasOrder } from '../writes/commitQueue.ts'
import { awaited } from '../writes/lifecycle.ts'
import type { RowBatch } from '../writes/rowBatch.ts'

/** A canvas's own row: made, saved, copied, and who may open it. */

/** The canvas's pages, owner or workspace may have changed: its backend may work from them. */
export function noteActorSettings(c: Canvas) {
  backendOf(c.id).noteSettings(c)
}

/** The canvas's content columns; its row is made with every column the first time. */
export function saveCanvas(rows: RowBatch, c: Canvas) {
  rows.put(t.canvases, insertColumns(c), Object.keys(canvasColumns(c)) as (keyof ReturnType<typeof canvasColumns>)[])
}

/** A change of who may open a canvas: the columns named, as they are to be. */
export interface CanvasAccessChange {
  ownerId?: string
  linkAccess?: LinkAccess
  workspaceId?: string | null
  folderId?: string | null
  /** take it out of the Community gallery too */
  unlist?: true
}

/** Write a change of the canvas's access (its owner, share link, workspace or folder) now, and
 *  only the columns it names: awaited by the store before memory changes (server/workspaces/accessReads.ts
 *  `accessWrite`). A canvas with no row fails, so the change is refused rather than lost.
 *
 *  The workspace the canvas ends up in is read under a share lock, so a change of its link-sharing
 *  policy (server/workspaces/workspaces.ts) waits for this write or this one for it: a link is never opened in
 *  a workspace that has stopped sharing (that fails), and a canvas moved into one loses its open
 *  link (`linkClosed`) and its gallery listing (`unlisted`) in the same write. */
export async function writeCanvasAccess(
  canvasId: string,
  change: CanvasAccessChange,
): Promise<{ linkClosed: boolean; unlisted: boolean; token: string | null }> {
  return db.transaction(async (tx) => {
    /* rows are locked workspace, then canvas: the order a workspace's sharing policy takes
       its row and its canvases' in (server/workspaces/workspaces.ts `setLinkSharing`), so the two never
       wait on each other. Which workspace is read first, without a lock */
    const [filed] = await tx
      .select({ workspaceId: t.canvases.workspaceId })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
    if (!filed) throw new Error(`canvas ${canvasId} has no row`)
    const workspaceId = change.workspaceId !== undefined ? change.workspaceId : filed.workspaceId
    const [workspace] = workspaceId
      ? await tx
          .select({ linkSharing: t.workspaces.linkSharing })
          .from(t.workspaces)
          .where(eq(t.workspaces.id, workspaceId))
          .for('share')
      : []
    const [row] = await tx
      .select({ workspaceId: t.canvases.workspaceId, linkAccess: t.canvases.linkAccess })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
      .for('update')
    if (!row) throw new Error(`canvas ${canvasId} has no row`)
    /* moved between the two reads: the policy read above is another workspace's */
    if (change.workspaceId === undefined && row.workspaceId !== filed.workspaceId)
      throw new Error(`canvas ${canvasId} changed workspace while its access was written`)
    const { linkAccess, unlist, ...rest } = change
    const stored = linkAccess !== undefined ? (storedLinkAccess(linkAccess) ?? null) : row.linkAccess
    const closed = workspace?.linkSharing === 'off'
    if (closed && linkAccess !== undefined && stored) throw new Error(`workspace ${workspaceId} does not share links`)
    const linkClosed = closed && !!stored
    const set = {
      ...rest,
      pendingActorRevoke: pendingActorRevoke(),
      ...(linkAccess !== undefined || linkClosed ? { linkAccess: linkClosed ? null : stored } : {}),
      ...(unlist || closed ? { publishedAt: null, description: null, category: null } : {}),
    }
    const [updated] = await tx
      .update(t.canvases)
      .set(set)
      .where(eq(t.canvases.id, canvasId))
      .returning({ token: t.canvases.pendingActorRevoke })
    return { linkClosed, unlisted: !!unlist || closed, token: updated!.token }
  })
}

/** Give an unowned canvas its owner, now, only while its row has none: false when another claim
 *  (or a change made in the database) got there first. */
export async function claimCanvasRow(canvasId: string, ownerId: string): Promise<boolean> {
  const rows = await db
    .update(t.canvases)
    .set({ ownerId })
    .where(and(eq(t.canvases.id, canvasId), isNull(t.canvases.ownerId)))
    .returning({ id: t.canvases.id })
  return rows.length > 0
}

/** Make a new canvas's row now, with every column: awaited before the canvas is handed out, so
 *  every canvas a request can see has a row to decide its access from. */
export function insertCanvas(c: Canvas): Promise<void> {
  noteActorSettings(c)
  return awaited(insertCanvasIn(db, c))
}

/** The same in the caller's transaction, beside rows of its own. */
export async function insertCanvasIn(tx: Pick<Db, 'insert'>, c: Canvas): Promise<void> {
  await tx.insert(t.canvases).values(insertColumns(c))
}

/** List a canvas in the Community gallery or describe it again (keeping its first listing date),
 *  or take it out (null), now: the listing columns only, awaited by the store before memory
 *  changes (server/workspaces/accessReads.ts `accessWrite`). Returns when it was first listed. A canvas with
 *  no row fails. A listing in a workspace that has stopped sharing beyond the team fails too: the
 *  workspace's policy is read under a share lock taken before the canvas's row lock, the order
 *  closing a workspace's sharing takes them in (server/workspaces/workspaces.ts `setLinkSharing`), so the two
 *  wait for each other rather than deadlock; a canvas moved meanwhile fails. */
export async function writeCanvasListing(
  canvasId: string,
  listing: { description: string | null; category: string } | null,
): Promise<number | null> {
  return db.transaction(async (tx) => {
    const [filed] = await tx
      .select({ workspaceId: t.canvases.workspaceId })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
    if (!filed) throw new Error(`canvas ${canvasId} has no row`)
    if (listing && filed.workspaceId) {
      const [workspace] = await tx
        .select({ linkSharing: t.workspaces.linkSharing })
        .from(t.workspaces)
        .where(eq(t.workspaces.id, filed.workspaceId))
        .for('share')
      if (workspace?.linkSharing === 'off')
        throw new Error(`workspace ${filed.workspaceId} does not share beyond the team`)
    }
    const [row] = await tx
      .select({ workspaceId: t.canvases.workspaceId, publishedAt: t.canvases.publishedAt })
      .from(t.canvases)
      .where(eq(t.canvases.id, canvasId))
      .for('update')
    if (!row) throw new Error(`canvas ${canvasId} has no row`)
    if (listing && row.workspaceId !== filed.workspaceId) throw new Error(`canvas ${canvasId} moved while listed`)
    const publishedAt = listing ? (row.publishedAt ?? Date.now()) : null
    await tx
      .update(t.canvases)
      .set({ publishedAt, description: listing?.description ?? null, category: listing?.category ?? null })
      .where(eq(t.canvases.id, canvasId))
    return publishedAt
  })
}

/** Is the canvas still there? Locked, so that its deletion waits, and takes what is stored for it meanwhile too. */
export async function holdCanvas(tx: Pick<Db, 'select'>, canvasId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(eq(t.canvases.id, canvasId))
    .for('key share')
  return rows.length > 0
}

/** Persist a newly duplicated canvas as one unit. Unlike ordinary live edits,
 * duplication must not report success until every copied row is durable. `stored` is the text of
 * the frames memory does not hold. Answers the revision the copy is at, from a backend that
 * counts them. */
export function saveCanvasCopy(c: Canvas, stored: StoredCopies = new Map()): Promise<{ revision: number } | undefined> {
  return awaited(backendNamed(c.frameStore).saveCopy(c, stored))
}

/** Persist a duplicated page as one unit: the canvas's new page list and
 * every copied frame land together or not at all, so a copy is never half
 * there after a crash. Like saveCanvasCopy, success means durable. */
export function savePageCopy(c: Canvas, frames: Frame[], stored: StoredCopies): Promise<void> {
  /* in the canvas's order, since it writes the row: a commit on its way must not land over the
     copy's page list, nor the copy over a later one.
     Never a canvas on an actor: its actor copies the frames (server/canvas/actor/actorHostCommands.ts) */
  return inCanvasOrder([c.id], () =>
    db.transaction(async (tx) => {
      await tx.update(t.canvases).set(canvasColumns(c)).where(eq(t.canvases.id, c.id))
      await insertCopiedFrames(tx, frames, stored, 'whole')
    }),
  )
}
