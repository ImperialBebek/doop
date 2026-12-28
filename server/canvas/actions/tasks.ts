import { nanoid } from 'nanoid'
import { isAgentsTask } from '../../../shared/agentIdentity.ts'
import { isJobWorker } from '../../../shared/agents.ts'
import { afterCommit } from '../../db/writes/journal.ts'
import type { Actor, AgentTask, Frame } from '../../../shared/types.ts'
import { agentTouch, broadcast, stored, edit, logActivity, resolveActor } from './effects.ts'
import { answerFeedback } from './feedback.ts'
import { tasksNow, fromTasks, onTasks, prependTask } from './taskLog.ts'

/* A silent MCP agent may still be thinking. Only a timeout can leave a
   resumable status, and only while its task is still in the canvas log. */
const resumeUntil = new WeakMap<AgentTask, number>()
const RESUME_MS = 10 * 60_000

function latestStatus(canvasId: string, actor: Actor) {
  return tasksNow(canvasId).find((t) => isAgentsTask(t, actor) && !t.queuedBy)
}

/** A server-side job that will never finish. Unlike a card there is nothing
 *  to retry in place — the person starts it again — so it ends, as a failure,
 *  with its last word saying what happened. */
function failJob(task: AgentTask, now: number, cause: string) {
  task.status = `${task.agentName} was interrupted by ${cause} — start it again`
  task.failedAt = now
  task.failureReason = task.status
  task.endedAt = now
}

/** Say what an agent is doing next to its face, without logging a task: for
 *  work whose board cards already are the tasks (a repo import), so a failed
 *  card never leaves a narration behind that reads as finished work. */
export function narrateAgent(canvasId: string, actor: Actor, status: string) {
  agentTouch(canvasId, actor, undefined, status.trim() || null)
}

/** Agent announces what it is working on right now (empty string clears it).
 *  `failed` is a status saying why a run stopped ("Hit a snag — waiting for
 *  a retry"): its row closes as a failure at once, so the clear at the end
 *  of the run cannot close it as done work. */
function setAgentStatusNow(canvasId: string, actor: Actor, status: string, options: { failed?: boolean } = {}) {
  const clean = status.trim()
  agentTouch(canvasId, actor, undefined, clean || null)

  /* board cards stay open until explicitly completed — a status change
     narrates work ON a card, it doesn't end it */
  const latest = latestStatus(canvasId, actor)
  if (latest?.endedAt) afterCommit(() => resumeUntil.delete(latest))
  const open = latest?.endedAt ? undefined : latest
  const now = Date.now()
  const failure = options.failed && clean ? { failedAt: now, failureReason: clean, endedAt: now } : undefined
  if (open?.status === clean) {
    /* A matching inferred task is now the agent's own announcement. */
    if (open.auto || failure) {
      edit(open)
      delete open.auto
      if (failure) Object.assign(open, failure)
      stored.saveTask(canvasId, open)
      broadcast(canvasId, { type: 'task', task: open })
    }
    return
  }
  const runStartedAt = open ? (open.runStartedAt ?? open.startedAt) : undefined
  if (open) {
    edit(open).endedAt = now
    stored.saveTask(canvasId, open)
    broadcast(canvasId, { type: 'task', task: open })
  }
  if (clean) {
    const task: AgentTask = {
      id: nanoid(8),
      agentName: actor.name,
      ...(actor.agentKey ? { agentKey: actor.agentKey } : {}),
      owner: actor.owner,
      color: actor.color,
      status: clean,
      startedAt: now,
      ...(runStartedAt ? { runStartedAt } : {}),
      ...failure,
    }
    prependTask(canvasId, task)
    stored.saveTask(canvasId, task)
    broadcast(canvasId, { type: 'task', task })
    logActivity(canvasId, actor, failure ? `stopped: ${clean}` : `is working on: ${clean}`)
  }
}

/* ------------------------------------------------------------------ */
/* Progress tasks: a server-side job (an import) shown the way an      */
/* agent's work is — a named worker in the Agents panel, one task, a   */
/* status that changes in place and a bar that fills.                  */
/* ------------------------------------------------------------------ */

/** Open a task with `total` countable steps for `actor`. Unlike
 *  setAgentStatus, later updates rewrite this one task instead of closing it
 *  and opening another — forty steps are one job, not forty tasks. */
function startProgressTaskNow(canvasId: string, actor: Actor, status: string, total: number): AgentTask {
  const task: AgentTask = {
    id: nanoid(8),
    agentName: actor.name,
    ...(actor.agentKey ? { agentKey: actor.agentKey } : {}),
    owner: actor.owner,
    color: actor.color,
    status,
    startedAt: Date.now(),
    progress: { done: 0, total: Math.max(1, total) },
  }
  prependTask(canvasId, task)
  stored.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
  agentTouch(canvasId, actor, undefined, status)
  logActivity(canvasId, actor, `started: ${status}`)
  return task
}

/** Move a progress task along: new wording, more steps done, or both. Also
 *  the job's heartbeat — presence would otherwise expire mid-import and fail
 *  the task as "disconnected". */
function advanceProgressTaskNow(
  canvasId: string,
  taskId: string,
  patch: { status?: string; done?: number; total?: number; frameId?: string },
) {
  const task = tasksNow(canvasId).find((t) => t.id === taskId)
  if (!task || task.endedAt || !task.progress) return
  edit(task)
  if (patch.status) task.status = patch.status
  const total = Math.max(1, patch.total ?? task.progress.total)
  /* A job learns its size as it goes, so the total can grow. The bar must not
     go backwards when it does: hold the fraction already shown, and let the
     newly discovered work slow the bar instead of rewinding it. */
  const shown = task.progress.done / task.progress.total
  const done = Math.max(patch.done ?? 0, Math.ceil(shown * total - 1e-9))
  task.progress = { done: Math.min(total, done), total }
  if (patch.frameId) task.frameIds = [...(task.frameIds ?? []), patch.frameId].slice(-TASK_FRAMES_CAP)
  stored.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
  agentTouch(canvasId, progressAgent(task), patch.frameId, task.status)
}

/** The worker a progress task belongs to, as its presence knows it. */
function progressAgent(task: AgentTask) {
  return { name: task.agentName, owner: task.owner, ...(task.agentKey ? { agentKey: task.agentKey } : {}) }
}

/** Close a progress task: done, or failed with the reason as its last word. */
function finishProgressTaskNow(canvasId: string, taskId: string, outcome: { status: string; failed?: boolean }) {
  const task = tasksNow(canvasId).find((t) => t.id === taskId)
  if (!task || task.endedAt) return
  const now = Date.now()
  edit(task).status = outcome.status
  if (outcome.failed) {
    task.failedAt = now
    task.failureReason = outcome.status
  } else if (task.progress) task.progress = { ...task.progress, done: task.progress.total }
  task.endedAt = now
  stored.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
  agentTouch(canvasId, progressAgent(task), undefined, null)
  logActivity(canvasId, resolveActor({ ...progressAgent(task), kind: 'agent' }), outcome.status)
}

/** Longest reply a card or feedback keeps; a run's closing words are a few
 *  sentences, so this only bounds a runaway answer. */
const MAX_REPLY_CHARS = 4000

/** Keep a run's closing words on the cards and feedback it worked on, with the
 *  label of the model it ran on: the agent's answer in the Agents tab's chat.
 *  A later stage of a pipeline card replaces its earlier stage's answer. */
export async function recordWorkReply(
  canvasId: string,
  work: { cardIds: string[]; feedbackIds: string[] },
  text: string,
  ranOn: string,
) {
  const clean = text.trim()
  if (!clean) return
  const reply = clean.length > MAX_REPLY_CHARS ? `${clean.slice(0, MAX_REPLY_CHARS - 1)}…` : clean
  await answerCards(canvasId, work.cardIds, { reply, ranOn })
  if (work.feedbackIds.length) await answerFeedback(work.feedbackIds, { reply, ranOn })
}

const answerCards = onTasks((canvasId: string, cardIds: string[], answer: { reply: string; ranOn: string }) => {
  for (const task of tasksNow(canvasId)) {
    if (!cardIds.includes(task.id)) continue
    Object.assign(edit(task), answer)
    stored.saveTask(canvasId, task)
    broadcast(canvasId, { type: 'task', task })
  }
})

/** True if the agent has an explicitly announced (non-auto) task open. */
function hasAnnouncedTaskNow(canvasId: string, actor: Actor): boolean {
  return tasksNow(canvasId).some((t) => isAgentsTask(t, actor) && !t.endedAt && !t.auto)
}

/** How many frames a task remembers — the Agents panel only ever jumps to the
 *  latest one; the rest are history for a sweeping multi-frame task. */
const TASK_FRAMES_CAP = 20

export type FrameWork = 'Designing' | 'Redesigning' | 'Tweaking' | 'continue'

/** Every frame write refreshes presence and can resume a timed-out announcement.
 *  Only design work needs a task. Continuing a reveal never starts another one. */
export function recordFrameWork(frame: Frame, actor: Actor, work?: FrameWork) {
  if (actor.kind !== 'agent') return
  const { canvasId, id: frameId } = frame
  const latest = actor.agentKey ? latestStatus(canvasId, actor) : undefined
  if (latest?.endedAt && Date.now() < (resumeUntil.get(latest) ?? 0)) {
    edit(latest)
    delete latest.endedAt
    noteFrame(canvasId, latest, frameId)
    afterCommit(() => {
      resumeUntil.delete(latest)
      if (!latest.endedAt) agentTouch(canvasId, actor, latest.frameIds?.at(-1), latest.status)
    })
  } else agentTouch(canvasId, actor, frameId)
  if (!work) return

  /* A claimed card and an announcement can be open side by side.
     Clicking either in the Agents panel should go to this frame. */
  let hasTask = false
  for (const open of tasksNow(canvasId)) {
    if (!isAgentsTask(open, actor) || open.endedAt) continue
    hasTask = true
    if (open.frameIds?.at(-1) === frameId) continue
    edit(open)
    noteFrame(canvasId, open, frameId)
  }
  if (hasTask || work === 'continue') return

  const task: AgentTask = {
    id: nanoid(8),
    agentName: actor.name,
    ...(actor.agentKey ? { agentKey: actor.agentKey } : {}),
    owner: actor.owner,
    color: actor.color,
    status: `${work} “${frame.name}”`,
    startedAt: Date.now(),
    auto: true,
    frameIds: [frameId],
  }
  prependTask(canvasId, task)
  stored.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
}

function noteFrame(canvasId: string, task: AgentTask, frameId: string) {
  task.frameIds = [...(task.frameIds ?? []).filter((id) => id !== frameId), frameId].slice(-TASK_FRAMES_CAP)
  stored.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
}

export function endAutoTask(canvasId: string, actor: Actor) {
  const open = tasksNow(canvasId).find((t) => isAgentsTask(t, actor) && !t.endedAt && t.auto)
  if (open) {
    edit(open).endedAt = Date.now()
    stored.saveTask(canvasId, open)
    broadcast(canvasId, { type: 'task', task: open })
  }
}

/** Close an agent's open tasks, e.g. when its presence expires. Only that
 *  agent's: another one sharing its name keeps working. */
function endAgentTasksNow(canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>, lastSeen?: number) {
  const agentName = agent.name
  for (const t of tasksNow(canvasId)) {
    if (isAgentsTask(t, agent) && !t.endedAt) {
      if (t.queuedBy && t.failedAt) continue
      edit(t)
      if (t.queuedBy) {
        /* Interrupted cards pause for a human decision; never auto-retry. */
        t.failedAt = Date.now()
        t.failureReason = `${agentName} disconnected before finishing. Retry when you are ready.`
      } else if (isJobWorker(t.agentName)) {
        /* a job that went silent past the presence window has stalled */
        failJob(t, Date.now(), 'a stalled job')
      } else {
        t.endedAt = Date.now()
        if (lastSeen !== undefined && t.agentKey && !t.auto && !t.failedAt && !t.progress)
          resumeUntil.set(t, lastSeen + RESUME_MS)
      }
      stored.saveTask(canvasId, t)
      broadcast(canvasId, { type: 'task', task: t })
    }
  }
}

export const setAgentStatus = onTasks(setAgentStatusNow)
export const startProgressTask = onTasks(startProgressTaskNow)
export const advanceProgressTask = onTasks(advanceProgressTaskNow)
export const finishProgressTask = onTasks(finishProgressTaskNow)

export const hasAnnouncedTask = fromTasks(hasAnnouncedTaskNow)
export const endAgentTasks = onTasks(endAgentTasksNow)
