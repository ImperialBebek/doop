import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import fs from 'node:fs'
import path from 'node:path'
import { AGENT_ROLES, isJobWorker, roleByAgentName } from '../../../shared/agents.ts'
import type { Canvas } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import { forgetRevisionsFiled } from '../writes/componentRows.ts'
import { bootComments, type LegacyComment } from './comments.ts'
import { frameQueue } from './frames.ts'

/** What boot reads and settles before anything opens a canvas. */

export interface Hydrated {
  /** `backfillElementIds` turns the path of each into a stamp */
  legacyComments: LegacyComment[]
}

/** What boot reads: no canvas (each is read when something opens it, `store.open`), only the
 *  comments still anchored the old way. */
export async function hydrate(): Promise<Hydrated> {
  const legacyComments = await bootComments()
  /* earlier revisions are read per canvas when something needs them (store.revisions.load) */
  forgetRevisionsFiled()
  return { legacyComments }
}

/** Has the database any canvas at all? What boot asks before it seeds or imports, since it reads
 *  no canvas. */
export async function anyCanvas(): Promise<boolean> {
  const [row] = await db.select({ id: t.canvases.id }).from(t.canvases).limit(1)
  return row !== undefined
}

/**
 * At boot, before anything reads a canvas's tasks: work the last process left half done ends
 * the way a person can see. A status task still open closes (no agent of that process will
 * post again); a server-side job (an import) it was running fails, its last word saying so; a
 * card an agent had claimed pauses as failed for a person to retry. Feedback an agent had
 * taken and not finished fails too, retryable.
 */
export async function settleInterruptedWork(now = Date.now()): Promise<void> {
  const stopped = 'The agent stopped before finishing. Retry when you are ready.'
  const [openTasks, takenFeedback] = await Promise.all([
    db
      .select({
        id: t.tasks.id,
        agentName: t.tasks.agentName,
        queuedBy: t.tasks.queuedBy,
        failedAt: t.tasks.failedAt,
        failureReason: t.tasks.failureReason,
      })
      .from(t.tasks)
      .where(isNull(t.tasks.endedAt)),
    db
      .select({ id: t.feedback.id, claimedBy: t.feedback.claimedBy, claimedByResident: t.feedback.claimedByResident })
      .from(t.feedback)
      .where(and(isNotNull(t.feedback.deliveredAt), isNull(t.feedback.completedAt), isNull(t.feedback.failedAt))),
  ])
  const closed: string[] = []
  const claimedCards: string[] = []
  const writes: Promise<unknown>[] = []
  for (const row of openTasks) {
    if (row.queuedBy != null) {
      if (row.agentName && row.failedAt == null) claimedCards.push(row.id)
    } else if (isJobWorker(row.agentName)) {
      const status = `${row.agentName} was interrupted by a server restart — start it again`
      writes.push(
        db
          .update(t.tasks)
          .set({ endedAt: now, status, failedAt: row.failedAt ?? now, failureReason: row.failureReason ?? status })
          .where(eq(t.tasks.id, row.id)),
      )
    } else closed.push(row.id)
  }
  if (closed.length) writes.push(db.update(t.tasks).set({ endedAt: now }).where(inArray(t.tasks.id, closed)))
  if (claimedCards.length)
    writes.push(
      db.update(t.tasks).set({ failedAt: now, failureReason: stopped }).where(inArray(t.tasks.id, claimedCards)),
    )
  /* a resident run's claim (or, from before claims recorded it, a built-in agent's) is this
     process's own run; any other claim was an outside agent's, cut off from this server */
  const resident = takenFeedback.filter(
    (row) => row.claimedByResident ?? roleByAgentName(row.claimedBy ?? undefined, AGENT_ROLES) != null,
  )
  const outside = takenFeedback.filter((row) => !resident.includes(row))
  const failFeedback = (rows: { id: string }[], failureReason: string) => {
    const ids = rows.map((row) => row.id)
    if (ids.length)
      writes.push(db.update(t.feedback).set({ failedAt: now, failureReason }).where(inArray(t.feedback.id, ids)))
  }
  failFeedback(resident, stopped)
  failFeedback(outside, 'Interrupted by a server restart. Retry when you are ready.')
  await Promise.all(writes)
}

/** One-time import of the pre-DB data/store.json so existing canvases survive. */
export async function importLegacyJson(): Promise<Canvas[] | null> {
  const file = path.join(process.cwd(), 'data', 'store.json')
  let parsed: Canvas[]
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  for (const c of parsed) {
    await db
      .insert(t.canvases)
      .values({ id: c.id, name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt })
      .onConflictDoNothing()
    for (const f of c.frames) await frameQueue.writeFrame(f)
  }
  fs.renameSync(file, `${file}.imported`)
  console.log(`[db] imported ${parsed.length} canvas(es) from legacy store.json`)
  return parsed
}
