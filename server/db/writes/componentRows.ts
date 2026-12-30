import { and, eq, lt } from 'drizzle-orm'
import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../../../shared/components.ts'
import type { Canvas } from '../../../shared/types.ts'
import { componentRow, revisionRows } from '../contentRows.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { queueComponentWrite } from './componentQueue.ts'

/* Definitions the database holds as they stand: what a canvas's read found, and every one whose
   write has landed. A reference is only as good as the row it renders from after a restart, so
   an instance of a definition not in here is stored written out. */
const storedDefs = new WeakSet<ComponentDef>()

export const isStored = (def: ComponentDef) => storedDefs.has(def)

/** The database holds this definition as it stands: it was read from there. */
export const noteStored = (def: ComponentDef) => void storedDefs.add(def)

/*
 * A component's earlier revisions are rows of component_revisions, written once each: a
 * save sends the small `components` row and only the revisions not yet filed, where the
 * row used to carry all twenty and was rewritten whole on every change (2026-11: 1 GB of
 * table for 135 MB of content). `revisionsFiled` is the newest revision of each component
 * known to be a row (what was read when its canvas's revisions were loaded, then every write
 * that landed); the inserts are ON CONFLICT DO NOTHING besides, so a revision is never
 * written over.
 *
 * Revisions are read per canvas when something needs them (`readComponentRevisions`, through
 * `store.revisions.load`), not at boot. Until a canvas's are read, memory's history of its
 * components holds only what was added since, and the store says so (`historyWhole` false): a
 * save then files what it carries and nothing else. It neither prunes the older rows nor drops
 * them for a definition made again under its id, both of which judge by a whole history.
 */
const revisionsFiled = new Map<string, number>()

/** most revision rows in one insert: nine parameters each, well under the protocol's 65,535 */
const REVISION_INSERT_BATCH = 500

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

/** `historyWhole`: the definition's history holds every revision the table keeps (its canvas's
 *  revisions were read, or it has none); false files what it carries and leaves the rest. */
export function saveComponent(canvasId: string, def: ComponentDef, historyWhole: boolean) {
  const row = componentRow(canvasId, def)
  const { canvasId: _canvasId, id: _id, createdAt: _createdAt, ...set } = row
  const { history } = def
  const key = componentKey(canvasId, def.id)
  /* inside the row's queue, so revisions are filed in the order their saves were made */
  queueComponentWrite(canvasId, def.id, async () => {
    const upsert = (on: Pick<typeof db, 'insert'>) =>
      on
        .insert(t.components)
        .values(row)
        .onConflictDoUpdate({ target: [t.components.canvasId, t.components.id], set })
    if (!historyWhole) {
      /* the canvas's revisions are not in memory: what this history added is filed, the rest left as it is */
      await db.transaction(async (tx) => {
        await upsert(tx)
        if (history.length)
          await tx
            .insert(t.componentRevisions)
            .values(revisionRows(canvasId, def.id, history))
            .onConflictDoNothing()
      })
      storedDefs.add(def)
      return
    }
    const filed = revisionsFiled.get(key)
    /* at or behind a revision already filed: this is not the definition those rows were
       kept for (one made again under its id), so they go rather than answer for it */
    const restarted = filed !== undefined && def.rev <= filed
    const added = restarted || filed === undefined ? history : history.filter((entry) => entry.rev > filed)
    if (!added.length && !restarted) {
      await upsert(db)
      storedDefs.add(def)
      return
    }
    await db.transaction(async (tx) => {
      await upsert(tx)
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
    storedDefs.add(def)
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

/** A copied canvas's components and their revisions, in the transaction that makes the copy. */
export async function insertCopiedComponents(tx: Pick<Db, 'insert'>, { id, components }: Canvas): Promise<void> {
  if (!components?.length) return
  await tx.insert(t.components).values(components.map((def) => componentRow(id, def)))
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
    storedDefs.add(def)
  }
}
