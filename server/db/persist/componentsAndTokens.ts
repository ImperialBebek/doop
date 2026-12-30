import { and, eq, sql } from 'drizzle-orm'
import type { ComponentDef, LibraryComponent } from '../../../shared/components.ts'
import type { DesignToken } from '../../../shared/designTokens.ts'
import { backendOf } from '../../canvas/canvasBackend.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'

/** Components, a canvas's published library and its design tokens. */

/** `historyWhole`: the definition's history holds every revision the table keeps (its canvas's
 *  revisions were read, or it has none); false files what it carries and leaves the rest. */
export function saveComponent(canvasId: string, def: ComponentDef, historyWhole: boolean) {
  backendOf(canvasId).saveComponent(canvasId, def, historyWhole)
}

export function deleteComponent(canvasId: string, id: string) {
  backendOf(canvasId).deleteComponent(canvasId, id)
}

export function saveLibraryComponent(rows: RowBatch, snapshot: LibraryComponent) {
  const row = { ...snapshot, code: snapshot.code ?? null, nested: snapshot.nested ?? null }
  const { canvasId: _canvasId, id: _id, ...set } = row
  rows.put(t.libraryComponents, row, Object.keys(set) as (keyof typeof set)[])
}

export function deleteLibraryComponent(rows: RowBatch, canvasId: string, id: string) {
  rows.drop(t.libraryComponents, { canvasId, id })
}

/** The canvases of a workspace that have published a library. */
export async function libraryCanvasIds(workspaceId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: t.canvases.id })
    .from(t.canvases)
    .innerJoin(t.libraryComponents, eq(t.libraryComponents.canvasId, t.canvases.id))
    .where(eq(t.canvases.workspaceId, workspaceId))
  return rows.map((row) => row.id)
}

/** What the canvases of a workspace have published, a row per component. `status` is the component's on its own
 *  canvas now, null when that canvas no longer has it. */
export async function readPublishedIn(workspaceId: string) {
  return db
    .select({
      canvasId: t.canvases.id,
      canvasName: t.canvases.name,
      workspaceId: t.canvases.workspaceId,
      folderId: t.canvases.folderId,
      componentId: t.libraryComponents.id,
      rev: t.libraryComponents.rev,
      publishedAt: t.libraryComponents.publishedAt,
      status: t.components.status,
    })
    .from(t.canvases)
    .innerJoin(t.libraryComponents, eq(t.libraryComponents.canvasId, t.canvases.id))
    .leftJoin(
      t.components,
      and(eq(t.components.canvasId, t.libraryComponents.canvasId), eq(t.components.id, t.libraryComponents.id)),
    )
    .where(eq(t.canvases.workspaceId, workspaceId))
}

/** The components that the canvases of a workspace took from a library, deleted ones included. */
export async function readLibraryLinksIn(workspaceId: string) {
  const rows = await db
    .select({
      canvasId: t.canvases.id,
      workspaceId: t.canvases.workspaceId,
      folderId: t.canvases.folderId,
      status: t.components.status,
      source: t.components.source,
    })
    .from(t.canvases)
    .innerJoin(t.components, eq(t.components.canvasId, t.canvases.id))
    .where(and(eq(t.canvases.workspaceId, workspaceId), sql`${t.components.source} ->> 'library' = 'true'`))
  return rows.flatMap(({ source, ...row }) => (source ? [{ ...row, source }] : []))
}

export function saveToken(rows: RowBatch, canvasId: string, token: DesignToken) {
  backendOf(canvasId).saveToken(rows, canvasId, token)
}

export function deleteToken(rows: RowBatch, canvasId: string, name: string) {
  backendOf(canvasId).deleteToken(rows, canvasId, name)
}
