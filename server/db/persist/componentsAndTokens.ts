import { eq } from 'drizzle-orm'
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

export function saveToken(rows: RowBatch, canvasId: string, token: DesignToken) {
  backendOf(canvasId).saveToken(rows, canvasId, token)
}

export function deleteToken(rows: RowBatch, canvasId: string, name: string) {
  backendOf(canvasId).deleteToken(rows, canvasId, name)
}
