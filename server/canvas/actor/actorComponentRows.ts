import { and, eq, exists, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { ComponentDef } from '../../../shared/components.ts'
import { db } from '../../db/index.ts'
import * as t from '../../db/schema.ts'
import { insertActorComponents, saveActorComponent } from '../../db/writes/componentRows.ts'
import { detached } from '../../db/writes/journal.ts'
import { isActorCanvas } from './actorCanvasRegistry.ts'
import { readActorComponents } from './actorContent.ts'

/* An actor canvas's `components` rows have no content and only serve lists over many canvases. The feeder writes them;
 * what it missed is written here. */

/** What tells one state of a component from another. Deleting one moves neither `rev` nor `updatedAt`. */
const stateOf = ({ rev, updatedAt, deletedAt }: ComponentDef) => `${rev}:${updatedAt}:${deletedAt ?? ''}`

/** Write what the actor holds and the rows (`filed`, as they were read) do not say. */
export function fileMissedComponents(canvasId: string, held: readonly ComponentDef[], filed: readonly ComponentDef[]) {
  /* deleted while its actor was read */
  if (!isActorCanvas(canvasId)) return
  const states = new Map(filed.map((def) => [def.id, stateOf(def)]))
  /* these stay, whatever becomes of the request that opened the canvas */
  detached(() => {
    for (const def of held) if (states.get(def.id) !== stateOf(def)) saveActorComponent(canvasId, def)
  })
}

/** The actor canvases with no component rows, in the workspaces that have a library. */
async function canvasesToFill(): Promise<string[]> {
  const library = alias(t.canvases, 'library')
  const inLibraryWorkspace = db
    .select({ one: sql`1` })
    .from(library)
    .innerJoin(t.libraryComponents, eq(t.libraryComponents.canvasId, library.id))
    .where(eq(library.workspaceId, t.canvases.workspaceId))
  const filed = db
    .select({ one: sql`1` })
    .from(t.components)
    .where(eq(t.components.canvasId, t.canvases.id))
  const rows = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(and(eq(t.canvases.frameStore, 'actor'), exists(inLibraryWorkspace), notExists(filed)))
  return rows.map((row) => row.id)
}

/** Fill the actor canvases from before these rows, one at a time, without loading them.
 *  Can go once every server that has actor canvases has run it. */
export async function fillActorComponentRows(): Promise<{ filled: number; failed: number }> {
  let filled = 0
  let failed = 0
  for (const canvasId of await canvasesToFill()) {
    try {
      const defs = await readActorComponents(canvasId)
      if (defs.length && (await fill(canvasId, defs))) filled++
    } catch (error) {
      failed++
      console.error('[canvas actors] the components of a canvas could not be filed', canvasId, error)
    }
  }
  return { filled, failed }
}

function fill(canvasId: string, defs: readonly ComponentDef[]): Promise<boolean> {
  return db.transaction(async (tx) => {
    /* held, so that a canvas being deleted takes these rows with it */
    const [standing] = await tx
      .select({ id: t.canvases.id })
      .from(t.canvases)
      .where(and(eq(t.canvases.id, canvasId), eq(t.canvases.frameStore, 'actor')))
      .for('key share')
    if (standing) await insertActorComponents(tx, canvasId, defs)
    return !!standing
  })
}
