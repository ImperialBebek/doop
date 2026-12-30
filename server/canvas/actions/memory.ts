import { nanoid } from 'nanoid'
import { atomic, detached, keep } from '../../db/writes/journal.ts'
import { mustSave } from '../../db/writes/notSaved.ts'
import { MAX_DECISION_CHARS } from '../../../shared/designDecisions.ts'
import * as settings from '../canvasSettings.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import type { Actor, DesignDecision } from '../../../shared/types.ts'
import { broadcast, stored } from './effects.ts'

/* Design memory: the decisions people settle with agents. They are never in memory: they are read from Postgres each
   time (`persist.readDecisions`). */

export const setDecisionCapture = atomic(function setDecisionCapture(canvasId: string, enabled: boolean) {
  if (!settings.setDecisionCapture(canvasId, enabled)) return false
  broadcast(canvasId, { type: 'decision:capture', enabled })
  return true
})

export async function deleteDecision(canvasId: string, id: string): Promise<boolean> {
  keep()
  if (!(await mustSave('memory.delete_decision', persist.deleteDecision(canvasId, id)))) return false
  detached(() => broadcast(canvasId, { type: 'decision:deleted', id }))
  return true
}

/** Record a settled design decision. Silent in the activity feed: the client
 *  toasts "Saved to Memory" instead. */
export const captureDecision = atomic(function captureDecision(
  canvasId: string,
  input: {
    text: string
    source: Exclude<DesignDecision['source'], 'feedback'>
    frameId?: string
    from: string
    agentName?: string
  },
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
  return decision
})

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
