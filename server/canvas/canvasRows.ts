import { and, asc, count, desc, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { toLinkAccess, type LinkAccess } from '../../shared/canvasRole.ts'
import { isCommunityCategory, type CommunityCategory } from '../../shared/types.ts'

/**
 * Counts and lists of canvases, read from their Postgres rows rather than from the server's copy
 * of every canvas: the admin pages, the workspace and folder counts, the Community gallery, a new
 * account's first canvas. A row's access columns are written before the change answers, so who
 * owns a canvas and where it is filed are current here; its name, last change and frames reach
 * the row a moment after an edit, so a caller takes those from the server's copy of a canvas it
 * holds (`store.getCanvas`) and from the row otherwise.
 */

/** How many canvases each of these workspaces (or folders) holds directly; one query. */
async function countBy(column: typeof t.canvases.workspaceId | typeof t.canvases.folderId, ids: readonly string[]) {
  if (!ids.length) return new Map<string, number>()
  const rows = await db
    .select({ id: column, n: count() })
    .from(t.canvases)
    .where(inArray(column, [...new Set(ids)]))
    .groupBy(column)
  return new Map(rows.flatMap((r) => (r.id ? [[r.id, r.n] as const] : [])))
}

export function countWorkspaceCanvases(workspaceIds: readonly string[]): Promise<Map<string, number>> {
  return countBy(t.canvases.workspaceId, workspaceIds)
}

export function countFolderCanvases(folderIds: readonly string[]): Promise<Map<string, number>> {
  return countBy(t.canvases.folderId, folderIds)
}

/** How many canvases each person owns. */
export async function countCanvasesByOwner(): Promise<Map<string, number>> {
  const rows = await db
    .select({ ownerId: t.canvases.ownerId, n: count() })
    .from(t.canvases)
    .where(isNotNull(t.canvases.ownerId))
    .groupBy(t.canvases.ownerId)
  return new Map(rows.flatMap((r) => (r.ownerId ? [[r.ownerId, r.n] as const] : [])))
}

/** Every canvas and every frame on the instance. */
export async function countCanvasesAndFrames(): Promise<{ canvases: number; frames: number }> {
  const [[canvases], [frames]] = await Promise.all([
    db.select({ n: count() }).from(t.canvases),
    db.select({ n: count() }).from(t.frames),
  ])
  return { canvases: canvases?.n ?? 0, frames: frames?.n ?? 0 }
}

/** The canvas signup made for this person (server/accounts/auth.ts): the oldest one they own. Undefined
 *  once they have deleted it, or for an account that predates the signup hook. */
export async function firstCanvasOf(userId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(eq(t.canvases.ownerId, userId))
    .orderBy(asc(t.canvases.createdAt))
    .limit(1)
  return row?.id
}

/** A canvas as the admin index lists it, from its row. */
export interface CanvasRowMeta {
  id: string
  name: string
  ownerId?: string
  workspaceId?: string
  folderId?: string
  linkAccess: LinkAccess
  createdAt: number
  updatedAt: number
  /** the stored preview: '' (nothing to show) and null (not worked out) are undefined here */
  previewFrameId?: string
  frameCount: number
  memberCount: number
}

/** The `limit` canvases changed last, newest first, and how many there are in all. */
export async function readAllCanvases(limit: number): Promise<{ total: number; canvases: CanvasRowMeta[] }> {
  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: t.canvases.id,
        name: t.canvases.name,
        ownerId: t.canvases.ownerId,
        workspaceId: t.canvases.workspaceId,
        folderId: t.canvases.folderId,
        linkAccess: t.canvases.linkAccess,
        createdAt: t.canvases.createdAt,
        updatedAt: t.canvases.updatedAt,
        previewFrameId: t.canvases.previewFrameId,
      })
      .from(t.canvases)
      .orderBy(desc(t.canvases.updatedAt))
      .limit(limit),
    db.select({ n: count() }).from(t.canvases),
  ])
  const ids = rows.map((r) => r.id)
  const [frames, members] = ids.length
    ? await Promise.all([
        db
          .select({ id: t.frames.canvasId, n: count() })
          .from(t.frames)
          .where(inArray(t.frames.canvasId, ids))
          .groupBy(t.frames.canvasId),
        db
          .select({ id: t.canvasMembers.canvasId, n: count() })
          .from(t.canvasMembers)
          .where(inArray(t.canvasMembers.canvasId, ids))
          .groupBy(t.canvasMembers.canvasId),
      ])
    : [[], []]
  const frameCount = new Map(frames.map((r) => [r.id, r.n]))
  const memberCount = new Map(members.map((r) => [r.id, r.n]))
  return {
    total: total?.n ?? 0,
    canvases: rows.map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.ownerId ? { ownerId: r.ownerId } : {}),
      ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
      ...(r.workspaceId && r.folderId ? { folderId: r.folderId } : {}),
      linkAccess: toLinkAccess(r.linkAccess),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      ...(r.previewFrameId ? { previewFrameId: r.previewFrameId } : {}),
      frameCount: frameCount.get(r.id) ?? 0,
      memberCount: memberCount.get(r.id) ?? 0,
    })),
  }
}

/** A Community listing as its rows hold it: the canvas and its frames made by people, oldest first. */
export interface PublishedRow {
  id: string
  name: string
  ownerId?: string
  workspaceId?: string
  description?: string
  category?: CommunityCategory
  publishedAt: number
  updatedAt: number
  copyCount: number
  frames: { id: string; name: string; width: number; height: number }[]
}

/** Every canvas listed in the Community gallery, newest listing first. A workspace that keeps its canvases to the team
 *  has none there. */
export async function readPublishedCanvases(): Promise<PublishedRow[]> {
  const rows = await db
    .select({
      id: t.canvases.id,
      name: t.canvases.name,
      ownerId: t.canvases.ownerId,
      workspaceId: t.canvases.workspaceId,
      description: t.canvases.description,
      category: t.canvases.category,
      publishedAt: t.canvases.publishedAt,
      updatedAt: t.canvases.updatedAt,
      copyCount: t.canvases.copyCount,
    })
    .from(t.canvases)
    .leftJoin(t.workspaces, eq(t.workspaces.id, t.canvases.workspaceId))
    .where(
      and(isNotNull(t.canvases.publishedAt), or(isNull(t.workspaces.linkSharing), ne(t.workspaces.linkSharing, 'off'))),
    )
    .orderBy(desc(t.canvases.publishedAt))
  const frames = rows.length
    ? await db
        .select({
          canvasId: t.frames.canvasId,
          id: t.frames.id,
          name: t.frames.name,
          width: t.frames.width,
          height: t.frames.height,
        })
        .from(t.frames)
        .where(
          and(
            inArray(
              t.frames.canvasId,
              rows.map((r) => r.id),
            ),
            or(isNull(t.frames.demo), eq(t.frames.demo, false)),
          ),
        )
        .orderBy(asc(t.frames.createdAt))
    : []
  const byCanvas = new Map<string, PublishedRow['frames']>()
  for (const { canvasId, ...frame } of frames) {
    const list = byCanvas.get(canvasId)
    if (list) list.push(frame)
    else byCanvas.set(canvasId, [frame])
  }
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    ...(r.ownerId ? { ownerId: r.ownerId } : {}),
    ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
    ...(r.description ? { description: r.description } : {}),
    ...(isCommunityCategory(r.category) ? { category: r.category } : {}),
    publishedAt: r.publishedAt ?? 0,
    updatedAt: r.updatedAt,
    copyCount: r.copyCount,
    frames: byCanvas.get(r.id) ?? [],
  }))
}
