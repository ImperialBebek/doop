import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm'
import type { CommentPlace } from '../../../shared/comments.ts'
import { storable } from '../../../shared/storableText.ts'
import type { ElementComment } from '../../../shared/types.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { holdCanvas } from './canvases.ts'

/* Comments are never in memory: a look at them reads them, and a change is one write that takes a comment only while it
   is as the change expects. */

/** How many comments of a canvas are shown, newest first. */
const COMMENTS_SHOWN = 100

const COMMENT_IS = {
  open: isNull(t.comments.resolvedAt),
  /* asks an agent for work that no agent took yet */
  waiting: and(
    eq(t.comments.forAgent, true),
    isNull(t.comments.claimedBy),
    isNull(t.comments.failedAt),
    isNull(t.comments.resolvedAt),
  ),
  failed: and(isNotNull(t.comments.failedAt), isNull(t.comments.resolvedAt)),
  /* still anchored by a positional CSS path from before element ids */
  unstamped: isNotNull(t.comments.selector),
}

/** The conversation a comment belongs to: its root and the replies. */
function threadOf({ canvasId, id, parentId }: Pick<ElementComment, 'canvasId' | 'id' | 'parentId'>) {
  const rootId = parentId ?? id
  return and(eq(t.comments.canvasId, canvasId), or(eq(t.comments.id, rootId), eq(t.comments.parentId, rootId)))
}

function commentOf(row: typeof t.comments.$inferSelect): ElementComment {
  return {
    id: row.id,
    canvasId: row.canvasId,
    ...(row.frameId != null ? { frameId: row.frameId } : {}),
    ...(row.elementId != null ? { elementId: row.elementId } : {}),
    ...(row.elementOrigin != null ? { elementOrigin: row.elementOrigin } : {}),
    snippet: row.snippet,
    ...(row.pageId != null ? { pageId: row.pageId } : {}),
    ...(row.x != null ? { x: row.x } : {}),
    ...(row.y != null ? { y: row.y } : {}),
    from: row.fromName,
    ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
    text: row.text,
    at: row.at,
    ...(row.forAgent ? { forAgent: true } : {}),
    ...(row.authorKind ? { authorKind: row.authorKind } : {}),
    ...(row.editedAt != null ? { editedAt: row.editedAt } : {}),
    ...(row.targetAgent != null ? { targetAgent: row.targetAgent } : {}),
    ...(row.claimedBy != null ? { claimedBy: row.claimedBy } : {}),
    ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
    ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
    ...(row.parentId != null ? { parentId: row.parentId } : {}),
  }
}

/** A canvas's newest `COMMENTS_SHOWN` comments, newest first. */
export async function readComments(canvasId: string): Promise<ElementComment[]> {
  const rows = await db
    .select()
    .from(t.comments)
    .where(eq(t.comments.canvasId, canvasId))
    .orderBy(desc(t.comments.at))
    .limit(COMMENTS_SHOWN)
  return rows.map(commentOf)
}

export async function readComment(id: string): Promise<ElementComment | undefined> {
  const [row] = await db.select().from(t.comments).where(eq(t.comments.id, id))
  return row && commentOf(row)
}

/** The whole conversation a comment belongs to, oldest first. */
export async function readThread(comment: ElementComment): Promise<ElementComment[]> {
  const rows = await db.select().from(t.comments).where(threadOf(comment)).orderBy(asc(t.comments.at))
  return rows.map(commentOf)
}

/** A canvas's comments that ask an agent for work no agent took yet, oldest first. */
export async function readWaitingComments(canvasId: string): Promise<ElementComment[]> {
  const waiting = and(eq(t.comments.canvasId, canvasId), COMMENT_IS.waiting)
  const rows = await db.select().from(t.comments).where(waiting).orderBy(asc(t.comments.at))
  return rows.map(commentOf)
}

/** Of these canvases, the ones with a comment asking an agent for work that no agent took yet. */
export async function canvasesWithWaitingComments(canvasIds: readonly string[]): Promise<Set<string>> {
  if (!canvasIds.length) return new Set()
  const rows = await db
    .selectDistinct({ canvasId: t.comments.canvasId })
    .from(t.comments)
    .where(and(COMMENT_IS.waiting, inArray(t.comments.canvasId, [...canvasIds])))
  return new Set(rows.map((row) => row.canvasId))
}

/* Each write answers the comments it stored or changed, as they are now. */

/** The columns of a comment's `CommentPlace`. */
const COMMENT_PLACE = {
  frameId: t.comments.frameId,
  elementId: t.comments.elementId,
  elementOrigin: t.comments.elementOrigin,
  snippet: t.comments.snippet,
  pageId: t.comments.pageId,
  x: t.comments.x,
  y: t.comments.y,
}

/** Store a new comment, unless its canvas is deleted. A reply goes where its thread is by now, later than all of it
 *  (`at` puts a thread in order), and there is none once the thread is resolved. */
export function insertComment(comment: ElementComment): Promise<ElementComment[]> {
  return db.transaction(async (tx) => {
    if (!(await holdCanvas(tx, comment.canvasId))) return []
    const { from, ...row } = comment
    let place: Partial<typeof t.comments.$inferInsert> = {}
    if (comment.parentId) {
      const root = and(eq(t.comments.id, comment.parentId), COMMENT_IS.open)
      /* locked, so the thread is neither resolved nor moved until the reply is in it */
      const [thread] = await tx.select(COMMENT_PLACE).from(t.comments).where(root).for('update')
      if (!thread) return []
      place = thread
    }
    const next = tx
      .select({ at: sql`max(${t.comments.at}) + 1` })
      .from(t.comments)
      .where(threadOf(comment))
    const rows = await tx
      .insert(t.comments)
      .values({
        ...storable({ ...row, fromName: from }),
        ...place,
        at: sql`greatest(${comment.at}::bigint, (${next}))`,
      })
      .returning()
    return rows.map(commentOf)
  })
}

/** Change these comments, the ones that are still in this state. */
export async function changeComments(
  ids: string[],
  state: keyof typeof COMMENT_IS,
  set: Partial<typeof t.comments.$inferInsert>,
): Promise<ElementComment[]> {
  const those = and(inArray(t.comments.id, ids), COMMENT_IS[state])
  const rows = await db.update(t.comments).set(storable(set)).where(those).returning()
  return rows.map(commentOf)
}

/** Reword a comment, unless it was resolved or edited since it was read. */
export async function rewordComment({ id, at, editedAt }: ElementComment, text: string): Promise<ElementComment[]> {
  const asRead = editedAt === undefined ? isNull(t.comments.editedAt) : eq(t.comments.editedAt, editedAt)
  const rows = await db
    .update(t.comments)
    .set(storable({ text, editedAt: Math.max(Date.now(), (editedAt ?? at) + 1) }))
    .where(and(eq(t.comments.id, id), COMMENT_IS.open, asRead))
    .returning()
  return rows.map(commentOf)
}

/** Wait for a reply on its way to this comment's thread, which holds the same lock: the next statement sees it. */
const lockComment = (tx: Pick<Db, 'select'>, id: string) =>
  tx.select({ id: t.comments.id }).from(t.comments).where(eq(t.comments.id, id)).for('update')

/** Take a whole thread to another place. */
export function moveThread(root: ElementComment, anchor: CommentPlace): Promise<ElementComment[]> {
  const nowhere = {
    frameId: null,
    elementId: null,
    elementOrigin: null,
    selector: null,
    pageId: null,
    x: null,
    y: null,
  }
  return db.transaction(async (tx) => {
    await lockComment(tx, root.id)
    const place = storable({ ...nowhere, ...anchor })
    const rows = await tx.update(t.comments).set(place).where(threadOf(root)).returning()
    return rows.map(commentOf)
  })
}

/** Resolve a comment, and with a root the open replies under it. */
export function resolveComments(comment: ElementComment, by: string): Promise<ElementComment[]> {
  const closing = and(comment.parentId ? eq(t.comments.id, comment.id) : threadOf(comment), COMMENT_IS.open)
  return db.transaction(async (tx) => {
    await lockComment(tx, comment.id)
    const rows = await tx.update(t.comments).set({ resolvedBy: by, resolvedAt: Date.now() }).where(closing).returning()
    return rows.map(commentOf)
  })
}

/** A comment still anchored by a positional CSS path, from before element ids. */
export interface LegacyComment {
  id: string
  frameId: string
  selector: string
}

/** At boot: a request an agent had claimed but not finished when the process stopped will not
 *  be finished, so it is failed, for the person to retry. Then the comments still anchored the old way. */
export async function bootComments(): Promise<LegacyComment[]> {
  await db
    .update(t.comments)
    .set({ failedAt: Date.now(), failureReason: 'The agent stopped before finishing. Retry when you are ready.' })
    .where(and(isNotNull(t.comments.claimedBy), isNull(t.comments.resolvedAt), isNull(t.comments.failedAt)))
  const legacy = await db
    .select({ id: t.comments.id, frameId: t.comments.frameId, selector: t.comments.selector })
    .from(t.comments)
    .where(
      and(isNull(t.comments.elementId), isNotNull(t.comments.frameId), notInArray(t.comments.selector, ['', 'body'])),
    )
  return legacy.flatMap(({ id, frameId, selector }) => (frameId && selector ? [{ id, frameId, selector }] : []))
}
