import { nanoid } from 'nanoid'
import { afterCommit, atomic, detached, unattended } from '../../db/writes/journal.ts'
import { MAX_DECISION_CHARS } from '../../../shared/designDecisions.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import type { Actor, DesignDecision, MemoryProposal } from '../../../shared/types.ts'
import { broadcast, stored, edit, prepend, setKey, dropKey, logActivity } from './effects.ts'
import { guidelineTitle, setGuideline } from './guidelines.ts'

/* Design memory captures decisions from feedback and proposes rules for the style guides. */
const decisionLog = new Map<string, DesignDecision[]>() // canvasId -> newest first
const proposalLog = new Map<string, MemoryProposal[]>() // canvasId -> newest first

/* A canvas's decisions and proposals are in memory while it is open, as its tasks are: read when
   something opens it (`memoryLogsGate`, through store.loadContent), changed there and stored with
   the operation that changed them, and dropped once it has been left alone (`evictMemoryLogs`).
   Their readers below run on a canvas that is open. */

/** canvases whose decisions and proposals are in memory -> when something last asked for them */
const memoryLogsUsed = new Map<string, number>()
const memoryLogsReading = new Map<string, Promise<void>>()

/** Undefined when the canvas's decisions and proposals are in memory (which counts as asking for
 *  them) or the canvas is not, else their read, shared by concurrent calls. */
export function memoryLogsGate(canvasId: string): Promise<void> | undefined {
  if (memoryLogsUsed.has(canvasId)) {
    memoryLogsUsed.set(canvasId, Date.now())
    return undefined
  }
  if (!store.canvasIfLoaded(canvasId)) return undefined
  let reading = memoryLogsReading.get(canvasId)
  if (!reading) {
    reading = persist
      .readMemoryLogs(canvasId)
      .then((read) => {
        if (memoryLogsUsed.has(canvasId) || !store.canvasIfLoaded(canvasId)) return
        /* joined to what was recorded while the read was out: same records, same lists */
        const join = <T extends { id: string; at: number }>(log: Map<string, T[]>, stored: T[]) => {
          const list = log.get(canvasId) ?? []
          const ids = new Set(list.map((record) => record.id))
          const joined = [...list, ...stored.filter((record) => !ids.has(record.id))].sort((a, b) => b.at - a.at)
          list.length = 0
          list.push(...joined)
          if (list.length) log.set(canvasId, list)
        }
        join(decisionLog, read.decisions)
        join(proposalLog, read.proposals)
        memoryLogsUsed.set(canvasId, Date.now())
      })
      .finally(() => memoryLogsReading.delete(canvasId))
    memoryLogsReading.set(canvasId, reading)
  }
  return reading
}

/** Drop the decisions and proposals of canvases `idle` passes, or that left memory. */
export function evictMemoryLogs(idle: (canvasId: string, usedAt: number) => boolean) {
  for (const [canvasId, usedAt] of memoryLogsUsed) {
    if (store.canvasIfLoaded(canvasId) && !idle(canvasId, usedAt)) continue
    decisionLog.delete(canvasId)
    proposalLog.delete(canvasId)
    memoryLogsUsed.delete(canvasId)
  }
}

export function getDecisions(canvasId: string): DesignDecision[] {
  return decisionLog.get(canvasId) ?? []
}

export function getProposals(canvasId: string): MemoryProposal[] {
  return proposalLog.get(canvasId) ?? []
}

export const setDecisionCapture = atomic(function setDecisionCapture(canvasId: string, enabled: boolean) {
  if (!store.setDecisionCapture(canvasId, enabled)) return false
  broadcast(canvasId, { type: 'decision:capture', enabled })
  return true
})

/** Delete a decision, and dismiss the pending suggestions that quote it. */
export const deleteDecision = atomic(function deleteDecision(canvasId: string, id: string, actor: Actor) {
  const decisions = getDecisions(canvasId)
  if (!decisions.some((d) => d.id === id)) return false
  setKey(
    decisionLog,
    canvasId,
    decisions.filter((d) => d.id !== id),
  )
  stored.deleteDecision(canvasId, id)
  broadcast(canvasId, { type: 'decision:deleted', id })
  /* A pending suggestion can still quote the deleted decision. Leave approved guides alone. */
  for (const proposal of getProposals(canvasId)) {
    if (proposal.status === 'pending' && proposal.basedOn.includes(id))
      resolveProposal(canvasId, proposal.id, false, actor)
  }
  return true
})

/** Record a settled design decision and poke the distiller. Deterministic and
 *  silent in the activity feed — the client toasts "Saved to Memory" instead. */
export const captureDecision = atomic(function captureDecision(
  canvasId: string,
  input: { text: string; source: DesignDecision['source']; frameId?: string; from: string; agentName?: string },
): DesignDecision | 'disabled' | null {
  if (store.getCanvas(canvasId)?.decisionCaptureEnabled === false) return 'disabled'
  /* Agents can report the same decision again. */
  if (input.source === 'chat' && getDecisions(canvasId).some((d) => d.text === input.text)) return null
  const decision: DesignDecision = {
    id: nanoid(8),
    text: input.text,
    source: input.source,
    ...(input.frameId ? { frameId: input.frameId } : {}),
    from: input.from,
    ...(input.agentName ? { agentName: input.agentName } : {}),
    at: Date.now(),
  }
  prepend(decisionLog, canvasId, decision)
  stored.saveDecision(canvasId, decision)
  broadcast(canvasId, { type: 'decision', decision })
  /* generalize the raw words into a preference, then maybe propose a rule
     (both no-ops without an API key). Dynamic import: distill depends on
     this module. */
  afterCommit(() =>
    detached(() => {
      import('../distill.ts').then((d) => d.onDecision(canvasId, decision.id)).catch(() => {})
    }),
  )
  return decision
})

/** The summarizer generalized a decision — attach it and re-broadcast
 *  (clients upsert by id, so open panels and toasts update in place). */
export const setDecisionSummary = (canvasId: string, id: string, summary: string) =>
  unattended(async () => {
    const decision = getDecisions(canvasId).find((d) => d.id === id)
    if (!decision) return
    edit(decision).summary = summary
    stored.saveDecision(canvasId, decision)
    broadcast(canvasId, { type: 'decision', decision })
  })

/** A connected agent reports a design decision its human made in conversation
 *  (the save_decision MCP tool) — the only party that hears that channel is
 *  the agent, so it is the reporter. Throws on bad input; returns undefined
 *  when the canvas is missing, null for a duplicate, or disabled for an opted-out canvas. */
export function recordChatDecision(
  canvasId: string,
  text: string,
  actor: Actor,
): DesignDecision | 'disabled' | null | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) throw new Error('decision text is empty')
  if (clean.length > MAX_DECISION_CHARS)
    throw new Error(
      `decision is ${clean.length} chars — save one decision and its rationale per call, at most ${MAX_DECISION_CHARS} characters; split longer feedback into separate calls by topic`,
    )
  return captureDecision(canvasId, {
    text: clean,
    source: 'chat',
    from: actor.owner ?? actor.name,
    agentName: actor.name,
  })
}

/** Decisions the distiller has not consumed yet. */
export function undistilledDecisions(canvasId: string): DesignDecision[] {
  return getDecisions(canvasId).filter((d) => !d.distilledAt)
}

/** Mark decisions consumed by a distiller run — even a run that produced no
 *  proposal, so the same set is never re-analyzed forever. */
export function markDecisionsDistilled(canvasId: string, ids: string[]) {
  const now = Date.now()
  for (const d of getDecisions(canvasId)) {
    if (ids.includes(d.id)) {
      edit(d).distilledAt = now
      stored.saveDecision(canvasId, d)
    }
  }
}

/** The distiller proposed a rule: store it pending and show it to the room. */
export function addProposal(
  canvasId: string,
  input: { guideName: string; guideTitle?: string; rule: string; rationale: string; basedOn: string[] },
): MemoryProposal {
  const proposal: MemoryProposal = {
    id: nanoid(8),
    guideName: input.guideName,
    ...(input.guideTitle ? { guideTitle: input.guideTitle } : {}),
    rule: input.rule,
    rationale: input.rationale,
    basedOn: input.basedOn,
    at: Date.now(),
    status: 'pending',
  }
  prepend(proposalLog, canvasId, proposal)
  stored.saveProposal(canvasId, proposal)
  broadcast(canvasId, { type: 'proposal', proposal })
  return proposal
}

/** A human accepted (rule lands in the guide, versioned like any edit) or
 *  dismissed a proposal. */
export const resolveProposal = atomic(function resolveProposal(
  canvasId: string,
  proposalId: string,
  accept: boolean,
  actor: Actor,
): MemoryProposal | undefined {
  const proposal = getProposals(canvasId).find((p) => p.id === proposalId)
  if (!proposal || proposal.status !== 'pending') return proposal
  if (accept) {
    const guide = store.getGuidelines(canvasId).find((d) => d.name === proposal.guideName)
    const markdown = guide
      ? `${guide.markdown}\n\n${proposal.rule}`
      : `# ${proposal.guideTitle ?? guidelineTitle({ name: proposal.guideName })}\n\n${proposal.rule}`
    setGuideline(canvasId, proposal.guideName, markdown, actor, undefined, guide ? undefined : proposal.guideTitle)
  }
  edit(proposal).status = accept ? 'accepted' : 'dismissed'
  proposal.resolvedBy = actor.name
  proposal.resolvedAt = Date.now()
  stored.saveProposal(canvasId, proposal)
  broadcast(canvasId, { type: 'proposal', proposal })
  if (accept) logActivity(canvasId, actor, `accepted a Memory rule into “${proposal.guideName}”`)
  return proposal
})

export function hydrateMemoryLogs(
  data: {
    decisions?: Map<string, DesignDecision[]>
    proposals?: Map<string, MemoryProposal[]>
  },
  now: number,
) {
  for (const [canvasId, list] of data.decisions ?? []) {
    decisionLog.set(canvasId, list)
    memoryLogsUsed.set(canvasId, now)
  }
  for (const [canvasId, list] of data.proposals ?? []) {
    proposalLog.set(canvasId, list)
    memoryLogsUsed.set(canvasId, now)
  }
}

export function dropMemoryLogs(canvasId: string) {
  dropKey(decisionLog, canvasId)
  dropKey(proposalLog, canvasId)
}
