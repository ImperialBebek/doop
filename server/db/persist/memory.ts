import { and, desc, eq } from 'drizzle-orm'
import type { DesignDecision } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'
import { LOG_CAP } from './logCap.ts'

/** Design memory: the decisions kept from a canvas. */

export function saveDecision(rows: RowBatch, canvasId: string, d: DesignDecision) {
  rows.put(t.decisions, {
    id: d.id,
    canvasId,
    text: d.text,
    source: d.source,
    frameId: d.frameId ?? null,
    fromName: d.from,
    agentName: d.agentName ?? null,
    at: d.at,
  })
}

/** False when there is no such decision. */
export async function deleteDecision(canvasId: string, id: string): Promise<boolean> {
  const decision = and(eq(t.decisions.canvasId, canvasId), eq(t.decisions.id, id))
  return (await db.delete(t.decisions).where(decision).returning({ id: t.decisions.id })).length > 0
}

/** A canvas's newest `LOG_CAP` decisions, newest first. */
export async function readDecisions(canvasId: string): Promise<DesignDecision[]> {
  const rows = await db
    .select()
    .from(t.decisions)
    .where(eq(t.decisions.canvasId, canvasId))
    .orderBy(desc(t.decisions.at))
    .limit(LOG_CAP)
  return rows.map(decisionOf)
}

/** Does the canvas have a decision in exactly these words? */
export async function hasDecision(canvasId: string, text: string): Promise<boolean> {
  const same = and(eq(t.decisions.canvasId, canvasId), eq(t.decisions.text, text))
  return (await db.select({ id: t.decisions.id }).from(t.decisions).where(same).limit(1)).length > 0
}

const decisionOf = (row: typeof t.decisions.$inferSelect): DesignDecision => ({
  id: row.id,
  text: row.text,
  ...(row.summary != null ? { summary: row.summary } : {}),
  source: row.source as DesignDecision['source'],
  ...(row.frameId != null ? { frameId: row.frameId } : {}),
  from: row.fromName,
  ...(row.agentName != null ? { agentName: row.agentName } : {}),
  at: row.at,
})
