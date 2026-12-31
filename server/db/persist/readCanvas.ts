import { eq, getTableColumns, sql } from 'drizzle-orm'
import { storedLinkAccess } from '../../../shared/canvasRole.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import type { TokenType } from '../../../shared/designTokens.ts'
import { normalizeFrameFields } from '../../../shared/frameFields.ts'
import { byStack } from '../../../shared/frameStack.ts'
import { type Canvas, type Frame, isCommunityCategory } from '../../../shared/types.ts'
import { noteActorCanvases } from '../../canvas/actor/actorFrames.ts'
import { unloadHtml } from '../../canvas/frames/frameHtml.ts'
import { db } from '../index.ts'
import { readPage } from '../pageRevisions.ts'
import { setPublication } from '../publication.ts'
import * as t from '../schema.ts'
import { noteStored } from '../writes/componentRows.ts'

const frameMetaColumns = {
  id: t.frames.id,
  canvasId: t.frames.canvasId,
  pageId: t.frames.pageId,
  name: t.frames.name,
  x: t.frames.x,
  y: t.frames.y,
  width: t.frames.width,
  height: t.frames.height,
  createdAt: t.frames.createdAt,
  updatedAt: t.frames.updatedAt,
  updatedBy: t.frames.updatedBy,
  demo: t.frames.demo,
  hidden: t.frames.hidden,
  locked: t.frames.locked,
  z: t.frames.z,
  rotation: t.frames.rotation,
  approval: t.frames.approval,
}

/** One canvas: its row, its frames without their HTML, members, components, tokens, guidelines and
 *  what it has published (publication.ts).
 *  What `store.open` reads for a canvas that is not in memory. Undefined when it has no row. */
export async function readCanvas(canvasId: string): Promise<Canvas | undefined> {
  const [[c], frameRows, guidelineRows, componentRows, tokenRows, memberRows, libraryRows] = await Promise.all([
    db.select().from(t.canvases).where(eq(t.canvases.id, canvasId)),
    /* every column but html: frame HTML is most of the database and loads
       per canvas when something needs it (store.load) */
    db.select(frameMetaColumns).from(t.frames).where(eq(t.frames.canvasId, canvasId)),
    db.select().from(t.guidelines).where(eq(t.guidelines.canvasId, canvasId)).orderBy(t.guidelines.name),
    db
      .select({
        ...getTableColumns(t.components),
        // A writer predating the index can leave edges from a previous transaction.
        references: sql<string[] | null>`(
          SELECT jsonb_agg(${t.componentDependencies.reference}) FROM ${t.componentDependencies}
          WHERE ${t.componentDependencies.canvasId}=${t.components.canvasId} AND ${t.componentDependencies.parentId}=${t.components.id}
            AND ${t.componentDependencies}.xmin = ${t.components}.xmin)`,
      })
      .from(t.components)
      .where(eq(t.components.canvasId, canvasId))
      .orderBy(t.components.name),
    db
      .select()
      .from(t.designTokens)
      .where(eq(t.designTokens.canvasId, canvasId))
      .orderBy(t.designTokens.order, t.designTokens.name),
    db.select().from(t.canvasMembers).where(eq(t.canvasMembers.canvasId, canvasId)).orderBy(t.canvasMembers.addedAt),
    db
      .select()
      .from(t.libraryComponents)
      .where(eq(t.libraryComponents.canvasId, canvasId))
      .orderBy(t.libraryComponents.name),
  ])

  if (!c) return undefined
  const canvas: Canvas = {
    id: c.id,
    name: c.name,
    pages: c.pages?.map(readPage),
    ...(c.guides?.length ? { guides: c.guides } : {}),
    ...(c.printColors?.length ? { printColors: c.printColors } : {}),
    ...(c.tokenThemes?.length ? { tokenThemes: c.tokenThemes } : {}),
    ...(!c.decisionCaptureEnabled ? { decisionCaptureEnabled: false } : {}),
    ownerId: c.ownerId ?? undefined,
    /* 'view' / 'comment' / 'edit'; null and anything unknown read as private */
    linkAccess: storedLinkAccess(c.linkAccess),
    ...(c.publishedAt != null ? { publishedAt: c.publishedAt } : {}),
    ...(c.description ? { description: c.description } : {}),
    ...(isCommunityCategory(c.category) ? { category: c.category } : {}),
    ...(c.copyCount ? { copyCount: c.copyCount } : {}),
    ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
    ...(c.workspaceId && c.folderId ? { folderId: c.folderId } : {}),
    ...(c.frameStore === 'actor' ? { frameStore: 'actor' as const } : {}),
    ...(c.thumbnailFrameId ? { thumbnailFrameId: c.thumbnailFrameId } : {}),
    ...(c.previewFrameId != null ? { previewFrameId: c.previewFrameId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    frames: [],
  }
  for (const m of memberRows) {
    ;(canvas.memberIds ??= []).push(m.userId)
    if (m.role === 'view' || m.role === 'comment') canvas.memberRoles = { ...canvas.memberRoles, [m.userId]: m.role }
  }
  for (const f of frameRows) {
    /* rows written before shared/frameFields.ts `frameRowFields` may hold false or a turn of 0 */
    const frame = normalizeFrameFields(f) as Frame
    unloadHtml(frame)
    canvas.frames.push(frame)
  }
  canvas.frames.sort(byStack)
  /* canvas-actors: its frames come from their rows like any other; the actor is read on load */
  noteActorCanvases([canvas])
  for (const row of componentRows) {
    const {
      canvasId: _canvasId,
      references,
      code,
      source,
      communityOrigin,
      status,
      deletedAt,
      deletedBy,
      renderRev,
      ...def
    } = row
    const read: ComponentDef = {
      ...def,
      ...(renderRev != null && renderRev < def.rev ? { renderRev } : {}),
      history: [],
      ...(code ? { code } : {}),
      ...(source ? { source } : {}),
      ...(communityOrigin ? { communityOrigin } : {}),
      ...(status === 'deleted' ? { status, deletedAt: deletedAt ?? def.updatedAt, deletedBy: deletedBy ?? '' } : {}),
    }
    noteStored(read, references ?? undefined)
    ;(canvas.components ??= []).push(read)
  }
  setPublication(
    canvas,
    libraryRows.map(({ code, nested, ...row }) => ({
      ...row,
      ...(code ? { code } : {}),
      ...(nested ? { nested } : {}),
    })),
  )
  for (const g of guidelineRows) {
    ;(canvas.guidelines ??= []).push({
      name: g.name,
      markdown: g.markdown,
      ...(g.title != null ? { title: g.title } : {}),
      updatedAt: g.updatedAt,
      updatedBy: g.updatedBy,
      ...(g.x != null ? { x: g.x } : {}),
      ...(g.y != null ? { y: g.y } : {}),
    })
  }
  for (const row of tokenRows) {
    ;(canvas.tokens ??= []).push({
      name: row.name,
      type: row.type as TokenType,
      value: row.value,
      ...(row.themes && Object.keys(row.themes).length ? { themes: row.themes } : {}),
      ...(row.description != null ? { description: row.description } : {}),
      order: row.order,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    })
  }
  return canvas
}
