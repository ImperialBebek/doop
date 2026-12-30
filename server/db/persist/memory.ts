import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { storable } from '../../../shared/storableText.ts'
import type { DesignDecision, MemoryProposal } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'
import { LOG_CAP } from './logCap.ts'

/** Design memory: the decisions kept from a canvas, and the rules suggested from them. */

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

/** The model's short form of a decision. Undefined once the decision is deleted. */
export async function setDecisionSummary(canvasId: string, id: string, summary: string) {
  const [row] = await db.update(t.decisions).set(storable({ summary })).where(decisionIs(canvasId, id)).returning()
  return row && decisionOf(row)
}

/** Delete a decision, and dismiss the pending suggestions that quote it: these are answered. Undefined when there is
 *  no such decision. */
export function deleteDecision(canvasId: string, id: string, by: string): Promise<MemoryProposal[] | undefined> {
  return db.transaction(async (tx) => {
    const deleted = await tx.delete(t.decisions).where(decisionIs(canvasId, id)).returning({ id: t.decisions.id })
    if (!deleted.length) return undefined
    const quoting = sql`${id} = any(string_to_array(${t.memoryProposals.basedOn}, ','))`
    const dismissed = await tx
      .update(t.memoryProposals)
      .set({ status: 'dismissed', resolvedBy: by, resolvedAt: Date.now() })
      .where(and(pendingOn(canvasId), quoting))
      .returning()
    return dismissed.map(proposalOf)
  })
}

const decisionIs = (canvasId: string, id: string) => and(eq(t.decisions.canvasId, canvasId), eq(t.decisions.id, id))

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
  ...(row.distilledAt != null ? { distilledAt: row.distilledAt } : {}),
})

/** Store a rule suggested from decisions, which are used up by it. False, and nothing stored, when one of them was
 *  deleted meanwhile. */
export function insertProposal(canvasId: string, proposal: MemoryProposal): Promise<boolean> {
  return db.transaction(async (tx) => {
    const evidence = and(eq(t.decisions.canvasId, canvasId), inArray(t.decisions.id, proposal.basedOn))
    /* locked, so none is deleted until the suggestion is there to be dismissed with it */
    const found = await tx.select({ id: t.decisions.id }).from(t.decisions).where(evidence).for('update')
    if (found.length < proposal.basedOn.length) return false
    await tx.update(t.decisions).set({ distilledAt: proposal.at }).where(evidence)
    const { basedOn, ...row } = proposal
    await tx.insert(t.memoryProposals).values(storable({ ...row, canvasId, basedOn: basedOn.join(',') }))
    return true
  })
}

/** Answer a suggested rule that is still pending: undefined when it is not. `then` goes with the answer: when it
 *  throws, the suggestion stays pending. */
export function answerProposal(
  canvasId: string,
  id: string,
  answer: Required<Pick<MemoryProposal, 'status' | 'resolvedBy' | 'resolvedAt'>>,
  then: (proposal: MemoryProposal) => void,
): Promise<MemoryProposal | undefined> {
  return db.transaction(async (tx) => {
    const pending = and(eq(t.memoryProposals.id, id), pendingOn(canvasId))
    const [row] = await tx.update(t.memoryProposals).set(answer).where(pending).returning()
    if (!row) return undefined
    const proposal = proposalOf(row)
    then(proposal)
    return proposal
  })
}

const pendingOn = (canvasId: string) =>
  and(eq(t.memoryProposals.canvasId, canvasId), eq(t.memoryProposals.status, 'pending'))

/** A canvas's newest `LOG_CAP` suggested rules, newest first. */
export async function readProposals(canvasId: string): Promise<MemoryProposal[]> {
  const rows = await db
    .select()
    .from(t.memoryProposals)
    .where(eq(t.memoryProposals.canvasId, canvasId))
    .orderBy(desc(t.memoryProposals.at))
    .limit(LOG_CAP)
  return rows.map(proposalOf)
}

const proposalOf = (row: typeof t.memoryProposals.$inferSelect): MemoryProposal => ({
  id: row.id,
  guideName: row.guideName,
  ...(row.guideTitle != null ? { guideTitle: row.guideTitle } : {}),
  rule: row.rule,
  rationale: row.rationale,
  basedOn: row.basedOn.split(',').filter(Boolean),
  at: row.at,
  status: row.status as MemoryProposal['status'],
  ...(row.resolvedBy != null ? { resolvedBy: row.resolvedBy } : {}),
  ...(row.resolvedAt != null ? { resolvedAt: row.resolvedAt } : {}),
})
