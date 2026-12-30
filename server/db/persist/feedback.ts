import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { storable } from '../../../shared/storableText.ts'
import type { TaskFeedback } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import { holdCanvas } from './canvases.ts'
import { LOG_CAP } from './logCap.ts'
import { runnerField } from './taskRows.ts'

/* Feedback is never in memory: a look at it reads it, and a change is one write that answers what it stored or changed. */

const FEEDBACK_IS = {
  /* not handed to an agent yet */
  waiting: and(isNull(t.feedback.deliveredAt), isNull(t.feedback.failedAt)),
  failed: isNotNull(t.feedback.failedAt),
  any: undefined,
}

function feedbackFromRow(row: typeof t.feedback.$inferSelect): TaskFeedback {
  return {
    id: row.id,
    taskId: row.taskId,
    canvasId: row.canvasId,
    agentName: row.agentName,
    ...(row.targetAgent != null ? { targetAgent: row.targetAgent } : {}),
    from: row.fromName,
    ...(row.fromUserId != null ? { fromUserId: row.fromUserId } : {}),
    ...runnerField(row.runner),
    text: row.text,
    at: row.at,
    ...(row.deliveredAt != null ? { deliveredAt: row.deliveredAt } : {}),
    ...(row.claimedBy != null ? { claimedBy: row.claimedBy } : {}),
    ...(row.claimedByResident != null ? { claimedByResident: row.claimedByResident } : {}),
    ...(row.completedAt != null ? { completedAt: row.completedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.reply != null ? { reply: row.reply } : {}),
    ...(row.ranOn != null ? { ranOn: row.ranOn } : {}),
  }
}

/** A canvas's newest feedback, newest first. */
export async function readFeedback(canvasId: string): Promise<TaskFeedback[]> {
  const rows = await db
    .select()
    .from(t.feedback)
    .where(eq(t.feedback.canvasId, canvasId))
    .orderBy(desc(t.feedback.at))
    .limit(LOG_CAP)
  return rows.map(feedbackFromRow)
}

/** A canvas's feedback not handed to an agent yet, oldest first, with the identity of the agent whose work it is about,
 *  from its task. */
export async function readWaitingFeedback(canvasId: string): Promise<TaskFeedback[]> {
  const rows = await db
    .select({ feedback: t.feedback, agentKey: t.tasks.agentKey })
    .from(t.feedback)
    .leftJoin(t.tasks, eq(t.tasks.id, t.feedback.taskId))
    .where(and(eq(t.feedback.canvasId, canvasId), FEEDBACK_IS.waiting))
    .orderBy(asc(t.feedback.at))
  return rows.map(({ feedback, agentKey }) => ({ ...feedbackFromRow(feedback), ...(agentKey ? { agentKey } : {}) }))
}

/** Store new feedback, unless its canvas is deleted. */
export function insertFeedback(feedback: TaskFeedback): Promise<TaskFeedback[]> {
  return db.transaction(async (tx) => {
    if (!(await holdCanvas(tx, feedback.canvasId))) return []
    const { from, runner, ...row } = feedback
    const values = storable({ ...row, fromName: from, runner: runner ? JSON.stringify(runner) : null })
    return (await tx.insert(t.feedback).values(values).returning()).map(feedbackFromRow)
  })
}

/** Change these entries, the ones that are still in this state. */
export async function changeFeedback(
  ids: string[],
  state: keyof typeof FEEDBACK_IS,
  set: Partial<typeof t.feedback.$inferInsert>,
): Promise<TaskFeedback[]> {
  const those = and(inArray(t.feedback.id, ids), FEEDBACK_IS[state])
  return (await db.update(t.feedback).set(storable(set)).where(those).returning()).map(feedbackFromRow)
}

export async function readFeedbackEntry(id: string): Promise<TaskFeedback | undefined> {
  const [row] = await db.select().from(t.feedback).where(eq(t.feedback.id, id))
  return row && feedbackFromRow(row)
}

/** Of these canvases, the ones with feedback not handed to an agent yet. */
export async function canvasesWithWaitingFeedback(canvasIds: readonly string[]): Promise<Set<string>> {
  if (!canvasIds.length) return new Set()
  const rows = await db
    .selectDistinct({ canvasId: t.feedback.canvasId })
    .from(t.feedback)
    .where(and(FEEDBACK_IS.waiting, inArray(t.feedback.canvasId, [...canvasIds])))
  return new Set(rows.map((row) => row.canvasId))
}
