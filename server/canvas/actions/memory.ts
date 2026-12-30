import { nanoid } from 'nanoid'
import { afterCommit, atomic, detached, keep, stand } from '../../db/writes/journal.ts'
import { mustSave } from '../../db/writes/notSaved.ts'
import { MAX_DECISION_CHARS } from '../../../shared/designDecisions.ts'
import * as settings from '../canvasSettings.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import type { Actor, DesignDecision, MemoryProposal } from '../../../shared/types.ts'
import { broadcast, stored, logActivity } from './effects.ts'
import { guidelineTitle, setGuideline } from './guidelines.ts'

/* Design memory: the decisions people settle with agents, and the rules suggested from them for the style guides.
   Nothing of it is in memory: it is read from Postgres each time (`persist.readDecisions`, `persist.readProposals`). */

export const setDecisionCapture = atomic(function setDecisionCapture(canvasId: string, enabled: boolean) {
  if (!settings.setDecisionCapture(canvasId, enabled)) return false
  broadcast(canvasId, { type: 'decision:capture', enabled })
  return true
})

/** Delete a decision, and dismiss the pending suggestions that quote it. Approved guides stay as they are. */
export async function deleteDecision(canvasId: string, id: string, actor: Actor): Promise<boolean> {
  keep()
  const dismissed = await mustSave('memory.delete_decision', persist.deleteDecision(canvasId, id, actor.name))
  if (!dismissed) return false
  detached(() => {
    broadcast(canvasId, { type: 'decision:deleted', id })
    for (const proposal of dismissed) broadcast(canvasId, { type: 'proposal', proposal })
  })
  return true
}

/** Record a settled design decision and poke the distiller. Deterministic and
 *  silent in the activity feed — the client toasts "Saved to Memory" instead. */
export const captureDecision = atomic(function captureDecision(
  canvasId: string,
  input: { text: string; source: DesignDecision['source']; frameId?: string; from: string; agentName?: string },
): DesignDecision | 'disabled' {
  if (store.getCanvas(canvasId)?.decisionCaptureEnabled === false) return 'disabled'
  const decision: DesignDecision = {
    id: nanoid(8),
    text: input.text,
    source: input.source,
    ...(input.frameId ? { frameId: input.frameId } : {}),
    from: input.from,
    ...(input.agentName ? { agentName: input.agentName } : {}),
    at: Date.now(),
  }
  stored.saveDecision(canvasId, decision)
  broadcast(canvasId, { type: 'decision', decision })
  /* generalize the raw words into a preference, then maybe propose a rule
     (both no-ops without an API key). Dynamic import: distill depends on
     this module. */
  afterCommit(() =>
    detached(() => {
      import('../distill.ts').then((d) => d.onDecision(canvasId, decision)).catch(() => {})
    }),
  )
  return decision
})

/** The summarizer generalized a decision — attach it and re-broadcast
 *  (clients upsert by id, so open panels and toasts update in place). */
export async function setDecisionSummary(canvasId: string, id: string, summary: string): Promise<void> {
  const decision = await mustSave('memory.summary', persist.setDecisionSummary(canvasId, id, summary))
  if (decision) broadcast(canvasId, { type: 'decision', decision })
}

/** A connected agent reports a design decision its human made in conversation
 *  (the save_decision MCP tool) — the only party that hears that channel is
 *  the agent, so it is the reporter. Throws on bad input; returns undefined
 *  when the canvas is missing, null for a duplicate, or disabled for an opted-out canvas. */
export async function recordChatDecision(
  canvasId: string,
  text: string,
  actor: Actor,
): Promise<DesignDecision | 'disabled' | null | undefined> {
  if (!store.getCanvas(canvasId)) return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) throw new Error('decision text is empty')
  if (clean.length > MAX_DECISION_CHARS)
    throw new Error(
      `decision is ${clean.length} chars — save one decision and its rationale per call, at most ${MAX_DECISION_CHARS} characters; split longer feedback into separate calls by topic`,
    )
  /* agents can report the same decision again */
  if (await persist.hasDecision(canvasId, clean)) return null
  return captureDecision(canvasId, {
    text: clean,
    source: 'chat',
    from: actor.owner ?? actor.name,
    agentName: actor.name,
  })
}

/** The distiller proposed a rule: store it pending and show it to the room. Undefined when one of the decisions it is
 *  based on was deleted while the model was at work. */
export async function addProposal(
  canvasId: string,
  input: Pick<MemoryProposal, 'guideName' | 'guideTitle' | 'rule' | 'rationale' | 'basedOn'>,
): Promise<MemoryProposal | undefined> {
  const proposal: MemoryProposal = { id: nanoid(8), ...input, at: Date.now(), status: 'pending' }
  if (!(await mustSave('memory.suggestion', persist.insertProposal(canvasId, proposal)))) return undefined
  broadcast(canvasId, { type: 'proposal', proposal })
  return proposal
}

/** A human accepted (rule lands in the guide, versioned like any edit) or
 *  dismissed a proposal. The first answer counts, and later ones get that one back. */
export async function resolveProposal(
  canvasId: string,
  proposalId: string,
  accept: boolean,
  actor: Actor,
): Promise<MemoryProposal | undefined> {
  /* the guide is stored after the answer: later, when Postgres refuses it now */
  stand()
  const answer = { status: accept ? 'accepted' : 'dismissed', resolvedBy: actor.name, resolvedAt: Date.now() } as const
  const answering = persist.answerProposal(canvasId, proposalId, answer, (proposal) => {
    if (accept) addRule(canvasId, proposal, actor)
  })
  const proposal = await mustSave('memory.answer', answering)
  if (!proposal) return (await persist.readProposals(canvasId)).find((p) => p.id === proposalId)
  detached(() => broadcast(canvasId, { type: 'proposal', proposal }))
  return proposal
}

function addRule(canvasId: string, { guideName, guideTitle, rule }: MemoryProposal, actor: Actor) {
  const guide = store.getGuidelines(canvasId).find((d) => d.name === guideName)
  const before = guide ? guide.markdown : `# ${guideTitle ?? guidelineTitle({ name: guideName })}`
  setGuideline(canvasId, guideName, `${before}\n\n${rule}`, actor, undefined, guide ? undefined : guideTitle)
  logActivity(canvasId, actor, `accepted a Memory rule into “${guideName}”`)
}
