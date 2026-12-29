import { and, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { storedLinkAccess } from '../../../shared/canvasRole.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { chunksBySize } from '../../lib/chunks.ts'
import { storedCopy, type StoredCopies } from '../../canvas/frames/frameCopies.ts'
import { readBatchChars } from '../../canvas/frames/frameSnapshot.ts'
import { frameRow } from '../contentRows.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'

/** every mutable canvas column but the access and listing ones, so insert and upsert can't drift apart */
export function canvasColumns(c: Canvas) {
  return {
    name: c.name,
    pages: c.pages ?? null,
    guides: c.guides?.length ? c.guides : null,
    printColors: c.printColors?.length ? c.printColors : null,
    tokenThemes: c.tokenThemes?.length ? c.tokenThemes : null,
    decisionCaptureEnabled: c.decisionCaptureEnabled ?? true,
    copyCount: c.copyCount ?? 0,
    thumbnailFrameId: c.thumbnailFrameId ?? null,
    previewFrameId: c.previewFrameId ?? null,
    updatedAt: c.updatedAt,
  }
}

/** Who may open the canvas: written when the row is made and when one of them changes
 *  (`writeCanvasAccess`), never by a content save, so a change made in the database is not put
 *  back by the next edit. */
function accessColumns(c: Canvas) {
  return {
    ownerId: c.ownerId ?? null,
    linkAccess: storedLinkAccess(c.linkAccess) ?? null,
    workspaceId: c.workspaceId ?? null,
    folderId: c.folderId ?? null,
  }
}

/** Its Community listing: written when the row is made and when the listing changes
 *  (`writeCanvasListing`, `writeCanvasAccess`), never by a content save, like the access columns. */
function listingColumns(c: Canvas) {
  return {
    publishedAt: c.publishedAt ?? null,
    description: c.description ?? null,
    category: c.category ?? null,
  }
}

/** Where a canvas's frames live is set once, when its row is made: a later save never writes
 *  it back, so `bun run flags move-back` sticks even while a server that still has the canvas
 *  on its actor keeps saving it. */
export function insertColumns(c: Canvas) {
  return {
    id: c.id,
    ...canvasColumns(c),
    ...listingColumns(c),
    ...accessColumns(c),
    frameStore: c.frameStore ?? null,
    createdAt: c.createdAt,
  }
}

/** Hold a workspace's row for the transaction, so it is not deleted meanwhile; false when it is gone. A
 *  transaction that writes more than one thing of a workspace starts with this: deleting the workspace
 *  takes its row first too, so neither waits for rows the other has. */
export async function holdWorkspaceRow(tx: Pick<Db, 'select'>, workspaceId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: t.workspaces.id })
    .from(t.workspaces)
    .where(eq(t.workspaces.id, workspaceId))
    .for('key share')
  return rows.length > 0
}

/** Hold a folder's row for the transaction, so it is not deleted under a canvas being filed in it
 *  (server/workspaces/folders.ts `deleteFolder` takes the same row); one already gone fails the write. */
export async function holdFolder(tx: Pick<Db, 'select'>, folderId: string): Promise<void> {
  const [folder] = await tx.select({ id: t.folders.id }).from(t.folders).where(eq(t.folders.id, folderId)).for('share')
  if (!folder) throw new Error(`folder ${folderId} is gone`)
}

/** Written with a change of who may open a canvas, for one on its actor: a fresh token until the actor has closed its
 *  sockets, so that an older confirmation cannot clear a newer one. */
export function pendingActorRevoke() {
  return sql`case when ${t.canvases.frameStore} = 'actor' then ${nanoid()} end`
}

const revocation = { id: t.canvases.id, token: t.canvases.pendingActorRevoke }

/** Have the actors among these canvases close their sockets, in the caller's transaction. */
export function revokeOnActorsIn(tx: Pick<Db, 'update'>, which: SQL) {
  return tx
    .update(t.canvases)
    .set({ pendingActorRevoke: pendingActorRevoke() })
    .where(and(eq(t.canvases.frameStore, 'actor'), which))
    .returning(revocation)
}

/** The actor closed them. */
export async function confirmActorRevocation(id: string, token: string): Promise<void> {
  await db
    .update(t.canvases)
    .set({ pendingActorRevoke: null })
    .where(and(eq(t.canvases.id, id), eq(t.canvases.pendingActorRevoke, token)))
}

/** Make every canvas of the workspace private, without a share link or a gallery listing. Answers those that had one. */
export async function closeSharingIn(tx: Pick<Db, 'update'>, workspaceId: string): Promise<string[]> {
  const { linkAccess, publishedAt } = t.canvases
  const rows = await tx
    .update(t.canvases)
    .set({ linkAccess: null, publishedAt: null, description: null, category: null })
    .where(and(eq(t.canvases.workspaceId, workspaceId), or(isNotNull(linkAccess), isNotNull(publishedAt))))
    .returning({ id: t.canvases.id })
  return rows.map((row) => row.id)
}

/** Give the workspace's canvases back to their owners' personal spaces. */
export function leaveWorkspaceIn(tx: Pick<Db, 'update'>, workspaceId: string) {
  return tx
    .update(t.canvases)
    .set({ workspaceId: null, folderId: null, pendingActorRevoke: pendingActorRevoke() })
    .where(eq(t.canvases.workspaceId, workspaceId))
    .returning(revocation)
}

/** A copied canvas's rows, all of them or none: what every canvas keeps in Postgres, wherever its
 *  design is kept. `rows` says whether that includes its frames' HTML, and `design` writes the
 *  rows of a design that is kept here too. */
export async function insertCopyRows(
  c: Canvas,
  stored: StoredCopies,
  rows: CopiedRows,
  design?: (tx: Pick<Db, 'insert'>) => Promise<void>,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (c.folderId) await holdFolder(tx, c.folderId)
    await tx.insert(t.canvases).values(insertColumns(c))

    await insertCopiedFrames(tx, c.frames, stored, rows)

    if (c.guidelines?.length) {
      await tx.insert(t.guidelines).values(
        c.guidelines.map((doc) => ({
          canvasId: c.id,
          name: doc.name,
          markdown: doc.markdown,
          title: doc.title ?? null,
          updatedAt: doc.updatedAt,
          updatedBy: doc.updatedBy,
          x: doc.x ?? null,
          y: doc.y ?? null,
        })),
      )
    }

    await design?.(tx)
  })
}

/** What the rows of copied frames hold: their HTML, or not, for a canvas whose actor keeps it. */
type CopiedRows = 'whole' | 'without HTML'

/** The rows of copied frames and of the assets they show, in statements of a bounded size: one of a
 *  whole page of large frames keeps the thread while it is put together. */
export async function insertCopiedFrames(
  tx: Pick<Db, 'insert'>,
  frames: readonly Frame[],
  stored: StoredCopies,
  rows: CopiedRows,
): Promise<void> {
  const copies = frames.map((frame) => ({ frame, ...storedCopy(frame, stored) }))
  for (const batch of chunksBySize(copies, ({ html }) => ROW_CHARS + html.length, readBatchChars)) {
    await tx.insert(t.frames).values(batch.map(({ frame, html }) => frameRow(frame, rows === 'whole' ? html : '')))
    const refs = batch.flatMap(({ frame, assets }) => [...assets].map((assetId) => ({ assetId, frameId: frame.id })))
    if (refs.length) await tx.insert(t.assetRefs).values(refs)
  }
}

/** what a frame's other columns count for: an empty frame has them too */
const ROW_CHARS = 1024
