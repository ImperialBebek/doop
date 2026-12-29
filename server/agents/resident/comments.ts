import * as actions from '../../canvas/actions.ts'
import { readComment } from '../../db/persist.ts'
import { resolvePersonMentions, withoutAgentMentions, type Mentionable } from '../../../shared/personMentions.ts'
import type { Actor, ElementComment } from '../../../shared/types.ts'
import type { RunState } from './runState.ts'

/**
 * Post the agent's words into a thread on this canvas. Never metered: the
 * resident is the one working, so a reply from it is not a new request. An
 * @mention in the text is turned into a plain name rather than queued, since
 * the agent would otherwise be commanding itself (or a colleague) through
 * its own reply. `awaiting` marks the thread as waiting on the person.
 */
export async function replyInThread(
  canvasId: string,
  commentId: string,
  text: string,
  actor: Actor,
  runState: Pick<RunState, 'repliedThreads' | 'awaitingThreads'>,
  awaiting = false,
  /** the people it may tag (server/canvas/canvasPeople.ts commentPeople) */
  people: readonly Mentionable[] = [],
): Promise<{ ok: true; reply: ElementComment } | { ok: false; error: string }> {
  /* agents' @mentions become plain names; people's stay, and are emailed */
  const clean = withoutAgentMentions(text, await actions.canvasRoster(canvasId), people).trim()
  if (!clean) return { ok: false, error: 'empty reply' }
  const found = await readComment(commentId)
  if (!found || found.canvasId !== canvasId) return { ok: false, error: 'no such comment on this canvas' }
  const open = await actions.openThread(commentId)
  if (!open) return { ok: false, error: 'thread resolved, or its frame is gone' }
  const reply = await actions.replyToComment(
    commentId,
    clean,
    actor.name,
    undefined,
    'agent',
    resolvePersonMentions(clean, people),
  )
  if (!reply) return { ok: false, error: 'thread resolved meanwhile' }
  runState.repliedThreads.add(open.root.id)
  if (awaiting) runState.awaitingThreads.add(open.root.id)
  return { ok: true, reply }
}

export type CommentOutcome = { ok: true; summary: string } | { ok: false; reason: string }

/**
 * Close the comments a run was about, telling their threads what happened,
 * one message per thread: a finished run resolves each thread after posting
 * its closing summary as the reply (unless the agent already answered there
 * itself), a failed one leaves the reason in the thread and marks the
 * comment failed for a retry. A thread the agent is waiting on an answer in
 * is handed back to the person instead, open and unclaimed.
 */
export async function settleComments(
  canvasId: string,
  comments: ElementComment[],
  actor: Actor,
  outcome: CommentOutcome,
  runState: Pick<RunState, 'repliedThreads' | 'awaitingThreads'>,
) {
  const words = (outcome.ok ? outcome.summary : outcome.reason).trim()
  const told = new Set<string>()
  for (const c of comments) {
    const rootId = c.parentId ?? c.id
    if (outcome.ok && runState.awaitingThreads.has(rootId)) {
      await actions.handBackComment(c.id, actor.name)
      continue
    }
    const answered = outcome.ok && runState.repliedThreads.has(rootId)
    if (words && !answered && !told.has(rootId)) {
      told.add(rootId)
      const posted = await replyInThread(canvasId, c.id, words, actor, runState)
      if (!posted.ok) console.warn(`[resident] could not reply in thread ${rootId}: ${posted.error}`)
    }
    if (outcome.ok) await actions.resolveComment(c.id, actor.name)
    else await actions.failComment(c.id, outcome.reason)
  }
}
