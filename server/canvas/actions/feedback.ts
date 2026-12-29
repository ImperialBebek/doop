import { nanoid } from 'nanoid'
import { afterCommit, unattended } from '../../db/writes/journal.ts'
import * as persist from '../../db/persist.ts'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import { roleByAgentName, type Roster } from '../../../shared/agents.ts'
import { runnerKey } from '../../../shared/agentRunner.ts'
import type { Actor, AgentTask, TaskFeedback } from '../../../shared/types.ts'
import { kickResident, logActivity, resolveActor, storeNow } from './effects.ts'
import { captureDecision } from './memory.ts'
import { canvasRoster, addressee } from './routing.ts'

/* Task feedback: people reply to a task in the UI, and the text is delivered to the agent inside its next MCP tool
   result (MCP is pull-based: that is our channel into the agent), or to a resident run. Nothing of it is in memory: it is
   read from Postgres each time (`persist.readFeedback`, `readWaitingFeedback`). */

const change = (...write: Parameters<typeof persist.changeFeedback>) =>
  storeNow(
    'feedback',
    () => persist.changeFeedback(...write),
    (feedback) => ({ type: 'feedback', feedback }),
  )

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

export const addTaskFeedback = (canvasId: string, taskId: string, from: string, text: string, fromUserId?: string) =>
  unattended(async () => {
    const clean = text.trim()
    const task = clean ? await persist.readTask(canvasId, taskId) : undefined
    if (!task) return undefined
    const said = await feedbackOn(canvasId, task, { from, fromUserId, text: clean })
    const [feedback] = await storeNow(
      'feedback',
      () => persist.insertFeedback(said),
      (added) => ({ type: 'feedback', feedback: added }),
    )
    if (!feedback) return undefined
    /* resident Doop agent picks feedback up instantly (no-op without an API
       key). Dynamic import: resident depends on this module. Feedback on an
       outside agent's work is that agent's for a minute: the residents hear
       again when it is open to them. */
    kickResident(canvasId)
    if (task.agentKey) afterCommit(() => setTimeout(() => kickResident(canvasId), OWNER_FIRST_MS).unref())
    logActivity(
      canvasId,
      resolveActor({ name: from, kind: 'user' }),
      `left feedback on ${task.agentName}’s task: “${clean}”`,
    )
    return feedback
  })

/** New feedback on a task. It goes back to the agent whose work it is about, unless that was an outside agent: then it
 *  stays open to whoever shows up. It runs on what the task ran on, so a reply to a card sent to the Claude Plan stays on
 *  the Claude Plan. */
async function feedbackOn(
  canvasId: string,
  task: AgentTask,
  said: { from: string; fromUserId?: string; text: string },
): Promise<TaskFeedback> {
  const target = roleByAgentName(task.agentName, await canvasRoster(canvasId))?.name
  return {
    id: nanoid(8),
    taskId: task.id,
    canvasId,
    agentName: task.agentName,
    ...(target ? { targetAgent: target } : {}),
    ...(task.runner ? { runner: task.runner } : {}),
    ...said,
    at: Date.now(),
  }
}

/** How long feedback on an outside agent's task waits for that agent before
 *  any agent may take it: the longest an agent's presence outlives its last
 *  tool call (server/realtime/presence.ts), so an agent still at work is asked first. */
export const OWNER_FIRST_MS = 60_000

/** After a restart nobody is still at work to wait for. */
const STARTED_AT = Date.now()

/** Feedback on an outside agent's work that is still that agent's alone:
 *  every other agent, a resident one too, waits out OWNER_FIRST_MS. */
export function awaitingOwner(f: TaskFeedback, now: number): boolean {
  return !!f.agentKey && f.at >= STARTED_AT && now - f.at < OWNER_FIRST_MS
}

/** The feedback takeFeedbackFor would claim, left unclaimed: what read-only
 *  tools mention without assigning anything. `runner` (a `runnerKey`) narrows
 *  it to one connection, since a run calls one model. */
export async function openFeedbackFor(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  payer?: string,
  runner?: string,
): Promise<TaskFeedback[]> {
  const waiting = await persist.readWaitingFeedback(canvasId)
  const roster = await canvasRoster(canvasId)
  const now = Date.now()
  return waiting.filter(
    (f) =>
      feedbackFor(f, agent, roster, now) &&
      (payer === undefined || (f.fromUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(f.runner) === runner),
  )
}

/** Open feedback this outside agent may take: everything addressed to it,
 *  plus untargeted feedback — that part stays a canvas-level queue where the
 *  first identified agent call wins, after the agent whose work it is about
 *  has had first pick (OWNER_FIRST_MS). */
export const takeFeedbackFor = (canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>) =>
  claimFeedback(canvasId, agent, false)

/** takeFeedbackFor for a resident run: the claim is marked in-process, which
 *  is what restart recovery fails as interrupted. */
export const takeResidentFeedbackFor = (canvasId: string, agentName: string, payer?: string, runner?: string) =>
  claimFeedback(canvasId, { name: agentName }, true, payer, runner)

function claimFeedback(
  canvasId: string,
  agent: Pick<Actor, 'name' | 'agentKey'>,
  resident: boolean,
  payer?: string,
  runner?: string,
): Promise<TaskFeedback[]> {
  return unattended(async () => {
    const open = await openFeedbackFor(canvasId, agent, payer, runner)
    if (!open.length) return []
    /* clients flip the entries to "picked up" */
    const claim = { deliveredAt: Date.now(), claimedBy: agent.name, claimedByResident: resident }
    const ids = open.map((f) => f.id)
    const claimed = await change(ids, 'waiting', claim)
    return claimed.sort((a, b) => b.at - a.at)
  })
}

export const failTaskFeedback = (feedbackId: string, reason: string) =>
  unattended(async () => {
    const [feedback] = await change([feedbackId], 'any', { failedAt: Date.now(), failureReason: reason })
    return feedback
  })

export const completeTaskFeedback = (feedbackId: string) =>
  unattended(async () => {
    const done = { completedAt: Date.now(), failedAt: null, failureReason: null }
    const [feedback] = await change([feedbackId], 'any', done)
    if (!feedback) return undefined
    /* addressed feedback is a settled design decision — capture it into Memory */
    captureDecision(feedback.canvasId, {
      text: feedback.text,
      source: 'feedback',
      from: feedback.from,
      agentName: feedback.claimedBy,
    })
    return feedback
  })

/** The closing words of the run that handled these, and what it ran on. */
export const answerFeedback = (feedbackIds: string[], answer: { reply: string; ranOn: string }) =>
  unattended(() => change(feedbackIds, 'any', answer))

const UNCLAIMED = { deliveredAt: null, claimedBy: null, completedAt: null, failedAt: null, failureReason: null }

/** Only feedback that failed is open to an agent again; any other stays as it is. */
export const retryTaskFeedback = (feedbackId: string, by: string) =>
  unattended(async () => {
    const [feedback] = await change([feedbackId], 'failed', UNCLAIMED)
    if (!feedback) return persist.readFeedbackEntry(feedbackId)
    logActivity(feedback.canvasId, resolveActor({ name: by, kind: 'user' }), 'retried agent feedback')
    kickResident(feedback.canvasId)
    return feedback
  })
