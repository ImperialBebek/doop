import { and, eq, lt, sql } from 'drizzle-orm'
import { referenceNames } from '../../../shared/componentCommands.ts'
import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../../../shared/components.ts'
import type { Canvas } from '../../../shared/types.ts'
import { actorComponentRow, componentRow, revisionRows } from '../contentRows.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { chunksOf } from '../../lib/chunks.ts'
import { queueComponentWrite } from './componentQueue.ts'

/* Definitions the database holds as they stand: what a canvas's read found, and every one whose
   write has landed. A reference is only as good as the row it renders from after a restart, so
   an instance of a definition not in here is stored written out. */
const storedDefs = new WeakMap<ComponentDef, readonly string[] | undefined>()

export const isStored = (def: ComponentDef) => storedDefs.has(def)

/** The database holds this definition as it stands: it was read from there. */
export const noteStored = (def: ComponentDef, names?: readonly string[]) => void storedDefs.set(def, names)
export const storedReferences = (def: ComponentDef) => storedDefs.get(def)

function children(template: string) {
  const names = [...referenceNames(template).keys()]
  // Unindexable raw overrides must not prevent saving the component.
  return names.some((name) => name.length > 256 || name.includes('\0') || !name.isWellFormed()) ? undefined : names
}

export async function insertDependencies(tx: Pick<Db, 'insert'>, canvasId: string, defs: readonly ComponentDef[]) {
  const edges = defs.flatMap((def) =>
    (children(def.template) ?? []).map((reference) => ({ canvasId, parentId: def.id, reference })),
  )
  for (const batch of chunksOf(edges, COMPONENT_INSERT_BATCH)) await tx.insert(t.componentDependencies).values(batch)
}

/*
 * Revisions are immutable. Until the full history is loaded, memory can contain only recent additions. Never use
 * a partial history to decide which older rows to prune.
 */
const revisionsFiled = new Map<string, number>()

/** most revision rows in one insert: nine parameters each, well under the protocol's 65,535 */
const REVISION_INSERT_BATCH = 500
/** Deleted components stay as rows and have no limit: all of them may not fit one statement's parameters. */
const COMPONENT_INSERT_BATCH = 500

const componentKey = (canvasId: string, id: string) => `${canvasId}\0${id}`

function noteRevisionsFiled(canvasId: string, id: string, history: readonly ComponentSnapshot[]) {
  const newest = history.at(-1)
  if (newest) revisionsFiled.set(componentKey(canvasId, id), newest.rev)
  else revisionsFiled.delete(componentKey(canvasId, id))
}

/** Of one canvas, or of all of them (boot). */
export function forgetRevisionsFiled(canvasId?: string) {
  if (canvasId === undefined) return revisionsFiled.clear()
  const prefix = componentKey(canvasId, '')
  for (const key of revisionsFiled.keys()) if (key.startsWith(prefix)) revisionsFiled.delete(key)
}

/** A canvas's component revisions as the table keeps them: component id -> its revisions,
 *  oldest first, the newest `MAX_COMPONENT_HISTORY` of each. */
export async function readComponentRevisions(canvasId: string): Promise<Map<string, ComponentSnapshot[]>> {
  const rows = await db
    .select()
    .from(t.componentRevisions)
    .where(eq(t.componentRevisions.canvasId, canvasId))
    .orderBy(t.componentRevisions.rev)
  const histories = new Map<string, ComponentSnapshot[]>()
  for (const { canvasId: _canvasId, componentId, renderRev, ...kept } of rows) {
    const entry: ComponentSnapshot = renderRev == null ? kept : { ...kept, renderRev }
    const history = histories.get(componentId)
    if (history) history.push(entry)
    else histories.set(componentId, [entry])
  }
  forgetRevisionsFiled(canvasId)
  for (const [id, history] of histories) {
    const kept = history.slice(-MAX_COMPONENT_HISTORY)
    histories.set(id, kept)
    noteRevisionsFiled(canvasId, id, kept)
  }
  return histories
}

const ofComponent = (canvasId: string, id: string) =>
  and(eq(t.componentRevisions.canvasId, canvasId), eq(t.componentRevisions.componentId, id))

async function upsertRow(
  on: Pick<Db, 'insert' | 'execute'>,
  row: ReturnType<typeof componentRow>,
  names: readonly string[] = [],
) {
  const { canvasId: _canvasId, id: _id, createdAt: _createdAt, ...set } = row
  const write = on
    .insert(t.components)
    .values(row)
    .onConflictDoUpdate({ target: [t.components.canvasId, t.components.id], set })
    .returning({ canvasId: t.components.canvasId, parentId: t.components.id })
  const edges = t.componentDependencies
  const refs = sql`${JSON.stringify(names)}::jsonb`
  await on.execute(sql`WITH saved AS ${write}, dropped AS (
      DELETE FROM ${edges} USING saved WHERE ${edges.canvasId}=saved.canvas_id AND ${edges.parentId}=saved.id
        AND NOT jsonb_exists(${refs},${edges.reference})
    )
    INSERT INTO ${edges} (canvas_id, parent_id, reference)
    SELECT saved.canvas_id, saved.id, jsonb_array_elements_text(${refs}) FROM saved
    ON CONFLICT (canvas_id,parent_id,reference) DO UPDATE SET reference=excluded.reference`)
}

/** `historyWhole`: the definition's history holds every revision the table keeps (its canvas's
 *  revisions were read, or it has none); false files what it carries and leaves the rest. */
export function saveComponent(canvasId: string, def: ComponentDef, historyWhole: boolean) {
  const row = componentRow(canvasId, def)
  const names = children(def.template)
  const { history } = def
  const key = componentKey(canvasId, def.id)
  /* inside the row's queue, so revisions are filed in the order their saves were made */
  queueComponentWrite(canvasId, def.id, async () => {
    if (!historyWhole) {
      /* the canvas's revisions are not in memory: what this history added is filed, the rest left as it is */
      await db.transaction(async (tx) => {
        await upsertRow(tx, row, names)
        if (history.length)
          await tx
            .insert(t.componentRevisions)
            .values(revisionRows(canvasId, def.id, history))
            .onConflictDoNothing()
      })
      noteStored(def, names)
      return
    }
    const filed = revisionsFiled.get(key)
    /* at or behind a revision already filed: this is not the definition those rows were
       kept for (one made again under its id), so they go rather than answer for it */
    const restarted = filed !== undefined && def.rev <= filed
    const added = restarted || filed === undefined ? history : history.filter((entry) => entry.rev > filed)
    if (!added.length && !restarted) {
      await upsertRow(db, row, names)
      noteStored(def, names)
      return
    }
    await db.transaction(async (tx) => {
      await upsertRow(tx, row, names)
      if (restarted) await tx.delete(t.componentRevisions).where(ofComponent(canvasId, def.id))
      if (!added.length) return
      await tx
        .insert(t.componentRevisions)
        .values(revisionRows(canvasId, def.id, added))
        .onConflictDoNothing()
      /* memory keeps the newest MAX_COMPONENT_HISTORY: the table keeps the same ones */
      const oldest = history[0]!.rev
      await tx
        .delete(t.componentRevisions)
        .where(and(ofComponent(canvasId, def.id), lt(t.componentRevisions.rev, oldest)))
    })
    noteRevisionsFiled(canvasId, def.id, history)
    noteStored(def, names)
  })
}

export function deleteComponent(canvasId: string, id: string) {
  queueComponentWrite(canvasId, id, async () => {
    await db.transaction(async (tx) => {
      await tx.delete(t.components).where(and(eq(t.components.canvasId, canvasId), eq(t.components.id, id)))
      await tx.delete(t.componentRevisions).where(ofComponent(canvasId, id))
    })
    revisionsFiled.delete(componentKey(canvasId, id))
  })
}

/** A component its canvas's actor has committed. */
export function saveActorComponent(canvasId: string, def: ComponentDef) {
  const row = actorComponentRow(canvasId, def)
  queueComponentWrite(canvasId, def.id, () => upsertRow(db, row))
}

/** The components of an actor canvas that has no rows of them yet. One written meanwhile is newer, and stays. */
export async function insertActorComponents(
  tx: Pick<Db, 'insert'>,
  canvasId: string,
  defs: readonly ComponentDef[] = [],
): Promise<void> {
  for (const batch of chunksOf(defs, COMPONENT_INSERT_BATCH))
    await tx
      .insert(t.components)
      .values(batch.map((def) => actorComponentRow(canvasId, def)))
      .onConflictDoNothing()
}

/** A copied canvas's components and their revisions, in the transaction that makes the copy. */
export async function insertCopiedComponents(tx: Pick<Db, 'insert'>, { id, components }: Canvas): Promise<void> {
  if (!components?.length) return
  for (const batch of chunksOf(components, COMPONENT_INSERT_BATCH))
    await tx.insert(t.components).values(batch.map((def) => componentRow(id, def)))
  await insertDependencies(tx, id, components)
  const revisions = components.flatMap((def) => revisionRows(id, def.id, def.history))
  for (let at = 0; at < revisions.length; at += REVISION_INSERT_BATCH) {
    await tx
      .insert(t.componentRevisions)
      .values(revisions.slice(at, at + REVISION_INSERT_BATCH))
      .onConflictDoNothing()
  }
}

/** That transaction landed: the copy's components are rows as they stand. */
export function noteCopiedComponents({ id, components }: Canvas) {
  for (const def of components ?? []) {
    noteRevisionsFiled(id, def.id, def.history)
    noteStored(def, children(def.template))
  }
}
