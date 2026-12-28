import { nanoid } from 'nanoid'
import { afterCommit } from '../../db/writes/journal.ts'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import { roleByAgentName, type Roster } from '../../../shared/agents.ts'
import { runnerKey, type RunnerPick } from '../../../shared/agentRunner.ts'
import type { Actor, TaskFeedback } from '../../../shared/types.ts'
import { broadcast, stored, kickResident, edit, logActivity, resolveActor } from './effects.ts'
import { captureDecision } from './memory.ts'
import { tasksNow, feedbackNow, fromTasks, onTasks, prependFeedback } from './taskLog.ts'
import { canvasRoster, addressee } from './routing.ts'

/** Feedback runs on what the task it answers ran on, so a reply to a card
 *  sent to the Claude Plan stays on the Claude Plan. The pick is kept on the
 *  feedback itself; the task history is only asked for feedback left before
 *  that, while its task is still there. */
export function feedbackRunner(f: TaskFeedback): RunnerPick | undefined {
  return f.runner ?? tasksNow(f.canvasId).find((t) => t.id === f.taskId)?.runner
}

/** Whether this agent may take a reply: one addressed to it, or one left for
 *  whoever shows up (the work it answers was an outside agent's), once that
 *  agent has had first pick. */
export function feedbackFor(
  f: TaskFeedback,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  roster: Roster,
  now: number,
): boolean {
  const target = addressee(f.targetAgent, roster)
  if (target && target !== agent.name) return false
  return f.agentKey === agentKeyOf(agent) || !awaitingOwner(f, now)
}

function addTaskFeedbackNow(
  canvasId: string,
  taskId: string,
  from: string,
  text: string,
  fromUserId?: string,
): TaskFeedback | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  const task = tasksNow(canvasId).find((t) => t.id === taskId)
  if (!task) return undefined
  /* a reply goes back to the agent whose work it is about — unless that was
     an outside agent, in which case it stays open to whoever shows up */
  const target = roleByAgentName(task.agentName, canvasRoster(canvasId))?.name
  const fb: TaskFeedback = {
    id: nanoid(8),
    taskId,
    canvasId,
    agentName: task.agentName,
    ...(task.agentKey ? { agentKey: task.agentKey } : {}),
    ...(target ? { targetAgent: target } : {}),
    from,
    ...(fromUserId ? { fromUserId } : {}),
    ...(task.runner ? { runner: task.runner } : {}),
    text: clean,
    at: Date.now(),
  }
  prependFeedback(canvasId, fb)
  stored.saveFeedback(fb)
  broadcast(canvasId, { type: 'feedback', feedback: fb })
  /* resident Doop agent picks feedback up instantly (no-op without an API
     key). Dynamic import: resident depends on this module. Feedback on an
     outside agent's work is that agent's for a minute: the residents hear
     again when it is open to them. */
  kickResident(canvasId)
  if (fb.agentKey) afterCommit(() => setTimeout(() => kickResident(canvasId), OWNER_FIRST_MS).unref())
  logActivity(
    canvasId,
    resolveActor({ name: from, kind: 'user' }),
    `left feedback on ${task.agentName}’s task: “${clean}”`,
  )
  return fb
}

/** How long feedback on an outside agent's task waits for that agent before
 *  any agent may take it: the longest an agent's presence outlives its last
 *  tool call (server/realtime/presence.ts), so an agent still at work is asked first. */
export const OWNER_FIRST_MS = 60_000

/** Feedback on an outside agent's work that is still that agent's alone:
 *  every other agent, a resident one too, waits out OWNER_FIRST_MS. */
export function awaitingOwner(f: TaskFeedback, now: number): boolean {
  return !!f.agentKey && now - f.at < OWNER_FIRST_MS
}

/** The feedback takeFeedbackFor would claim, left unclaimed: what read-only
 *  tools mention without assigning anything. */
function openFeedbackForNow(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  payer?: string,
  runner?: string,
): TaskFeedback[] {
  const roster = canvasRoster(canvasId)
  const now = Date.now()
  return feedbackNow(canvasId).filter(
    (f) =>
      !f.deliveredAt &&
      !f.failedAt &&
      feedbackFor(f, agent, roster, now) &&
      (payer === undefined || (f.fromUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(feedbackRunner(f)) === runner),
  )
}

/** Open feedback this outside agent may take: everything addressed to it,
 *  plus untargeted feedback — that part stays a canvas-level queue where the
 *  first identified agent call wins, after the agent whose work it is about
 *  has had first pick (OWNER_FIRST_MS). */
function takeFeedbackForNow(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  payer?: string,
  runner?: string,
): TaskFeedback[] {
  return claimFeedback(canvasId, agent, false, payer, runner)
}

/** takeFeedbackFor for a resident run: the claim is marked in-process, which
 *  is what restart recovery fails as interrupted. */
function takeResidentFeedbackForNow(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): TaskFeedback[] {
  return claimFeedback(canvasId, { name: agentName }, true, payer, runner)
}

/** `runner` (a `runnerKey`) narrows the claim to one connection, since a run
 *  calls one model. */
function claimFeedback(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  resident: boolean,
  payer?: string,
  runner?: string,
): TaskFeedback[] {
  const pending = openFeedbackForNow(canvasId, agent, payer, runner)
  for (const f of pending) {
    edit(f).deliveredAt = Date.now()
    f.claimedBy = agent.name
    f.claimedByResident = resident
    stored.saveFeedback(f)
    broadcast(canvasId, { type: 'feedback', feedback: f }) // clients flip the entry to "picked up"
  }
  return pending
}

/** A canvas's feedback entry, by id. */
function feedbackOn(canvasId: string, feedbackId: string): TaskFeedback | undefined {
  return feedbackNow(canvasId).find((f) => f.id === feedbackId)
}

function failTaskFeedbackNow(canvasId: string, feedbackId: string, reason: string): TaskFeedback | undefined {
  const feedback = feedbackOn(canvasId, feedbackId)
  if (!feedback) return undefined
  edit(feedback).failedAt = Date.now()
  feedback.failureReason = reason
  stored.saveFeedback(feedback)
  broadcast(canvasId, { type: 'feedback', feedback })
  return feedback
}

function completeTaskFeedbackNow(canvasId: string, feedbackId: string): TaskFeedback | undefined {
  const feedback = feedbackOn(canvasId, feedbackId)
  if (!feedback) return undefined
  edit(feedback).completedAt = Date.now()
  delete feedback.failedAt
  delete feedback.failureReason
  stored.saveFeedback(feedback)
  broadcast(canvasId, { type: 'feedback', feedback })
  /* addressed feedback is a settled design decision — capture it into Memory */
  captureDecision(canvasId, {
    text: feedback.text,
    source: 'feedback',
    from: feedback.from,
    agentName: feedback.claimedBy,
  })
  return feedback
}

function retryTaskFeedbackNow(canvasId: string, feedbackId: string, by: string): TaskFeedback | undefined {
  const feedback = feedbackOn(canvasId, feedbackId)
  if (!feedback) return undefined
  if (!feedback.failedAt) return feedback
  edit(feedback)
  delete feedback.deliveredAt
  delete feedback.claimedBy
  delete feedback.completedAt
  delete feedback.failedAt
  delete feedback.failureReason
  stored.saveFeedback(feedback)
  broadcast(canvasId, { type: 'feedback', feedback })
  logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), 'retried agent feedback')
  kickResident(canvasId)
  return feedback
}

export const addTaskFeedback = onTasks(addTaskFeedbackNow)
export const openFeedbackFor = fromTasks(openFeedbackForNow)
export const takeFeedbackFor = onTasks(takeFeedbackForNow)
export const takeResidentFeedbackFor = onTasks(takeResidentFeedbackForNow)
export const failTaskFeedback = onTasks(failTaskFeedbackNow)
export const completeTaskFeedback = onTasks(completeTaskFeedbackNow)
export const retryTaskFeedback = onTasks(retryTaskFeedbackNow)
