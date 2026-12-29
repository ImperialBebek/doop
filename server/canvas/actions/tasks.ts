import { nanoid } from 'nanoid'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import { isJobWorker } from '../../../shared/agents.ts'
import { atCommitOn, storeRow, unattended } from '../../db/writes/journal.ts'
import { NotSaved } from '../../db/writes/notSaved.ts'
import * as persist from '../../db/persist.ts'
import type { Actor, AgentTask, Frame } from '../../../shared/types.ts'
import { agentTouch, broadcast, logActivity, resolveActor, storeNow } from './effects.ts'
import { answerFeedback } from './feedback.ts'

/* What an agent says it works on is a task: a new status completes the one before, so the Agents panel shows a history
   of its work. A server-side job (an import) has one too, with a bar that fills, and so is each card on the board
   (cards.ts). They are in Postgres only, and a change is one write there. */

type Agent = Pick<Actor, 'name' | 'agentKey'>

const tell = (canvasId: string, tasks: AgentTask[]) => {
  for (const task of tasks) broadcast(canvasId, { type: 'task', task })
}

/** Change tasks at once, and tell the room how they are now. Answers what was stored. */
export async function changeWork(
  canvasId: string,
  of: persist.WorkOf,
  decide: persist.DecideWork,
  tried?: persist.Tried,
): Promise<AgentTask[]> {
  let stored: AgentTask[] = []
  const write = async () => {
    const changed = await persist.changeWork(canvasId, of, decide, tried)
    stored = changed.stored
    return changed.now.map((task) => ({ canvasId, task }))
  }
  await storeNow('tasks', write, ({ task }) => ({ type: 'task', task }))
  return stored
}

/** `unattended` for work that makes one change of tasks: hands it the `tried` of that change. */
export function untilDone<T>(work: (tried: persist.Tried) => Promise<T>): Promise<T> {
  const tried: persist.Tried = {}
  return unattended(() => work(tried))
}

/** `changeWork` as part of the operation that changes a frame: stored with it, and undone with it. */
function changeWorkWithCommit(
  canvasId: string,
  of: persist.WorkOf,
  decide: persist.DecideWork,
  then: (stored: AgentTask[]) => void = () => {},
) {
  let changed: persist.ChangedWork = { stored: [], now: [] }
  storeRow(canvasId, (rows) =>
    persist.changeWorkWith(rows, canvasId, of, decide, (work) => {
      changed = work
    }),
  )
  atCommitOn(canvasId, () => () => {
    then(changed.stored)
    tell(canvasId, changed.now)
  })
}

function newTask(actor: Actor, status: string, at: number): AgentTask {
  return {
    id: nanoid(8),
    agentName: actor.name,
    ...(actor.agentKey ? { agentKey: actor.agentKey } : {}),
    owner: actor.owner,
    color: actor.color,
    status,
    startedAt: at,
  }
}

/* A silent MCP agent may still be thinking: a status that only its timeout ended opens again with its next frame write.
   By canvas and agent, for as long as that may happen. */
const resumeUntil = new Map<string, { id: string; until: number }>()
const RESUME_MS = 10 * 60_000

const resumeKey = (canvasId: string, agent: Agent) => `${canvasId} ${agentKeyOf(agent)}`

function mayResume(canvasId: string, agent: Agent, id: string, until: number) {
  const now = Date.now()
  for (const [key, entry] of resumeUntil) if (entry.until <= now) resumeUntil.delete(key)
  resumeUntil.set(resumeKey(canvasId, agent), { id, until })
}

/** The status that this agent's next frame write opens again, if there is one. */
function resumable(canvasId: string, agent: Agent): string | undefined {
  const timedOut = resumeUntil.get(resumeKey(canvasId, agent))
  return timedOut && Date.now() < timedOut.until ? timedOut.id : undefined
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
export function setAgentStatus(canvasId: string, actor: Actor, status: string, options: { failed?: boolean } = {}) {
  const clean = status.trim()
  const now = Date.now()
  const failure = options.failed && clean ? { failedAt: now, failureReason: clean, endedAt: now } : undefined
  const next = clean ? { ...newTask(actor, clean, now), ...failure } : undefined
  return untilDone(async (tried) => {
    agentTouch(canvasId, actor, undefined, clean || null)
    resumeUntil.delete(resumeKey(canvasId, actor))
    const decide = (tasks: AgentTask[]) => {
      const open = tasks.filter((task) => !task.queuedBy)
      const [latest] = open
      /* A matching inferred task is now the agent's own announcement. */
      if (latest?.status === clean) return latest.auto || failure ? [{ ...latest, auto: undefined, ...failure }] : []
      const ended = open.map((task) => ({ ...task, endedAt: now }))
      if (!next) return ended
      const runStartedAt = latest && (latest.runStartedAt ?? latest.startedAt)
      return [...ended, { ...next, ...(runStartedAt ? { runStartedAt } : {}) }]
    }
    const changed = await changeWork(canvasId, { agent: actor }, decide, tried)
    if (next && changed.some(({ id }) => id === next.id))
      logActivity(canvasId, actor, failure ? `stopped: ${clean}` : `is working on: ${clean}`)
  })
}

/* ------------------------------------------------------------------ */
/* Progress tasks: a server-side job (an import) shown the way an      */
/* agent's work is — a named worker in the Agents panel, one task, a   */
/* status that changes in place and a bar that fills.                  */
/* ------------------------------------------------------------------ */

/** Open a task with `total` countable steps for `actor`. Unlike
 *  setAgentStatus, later updates rewrite this one task instead of closing it
 *  and opening another — forty steps are one job, not forty tasks. */
export function startProgressTask(canvasId: string, actor: Actor, status: string, total: number): Promise<AgentTask> {
  const task = { ...newTask(actor, status, Date.now()), progress: { done: 0, total: Math.max(1, total) } }
  return unattended(async () => {
    await changeWork(canvasId, { id: task.id }, () => [task])
    agentTouch(canvasId, actor, undefined, status)
    logActivity(canvasId, actor, `started: ${status}`)
    return task
  })
}

/** Move a progress task along: new wording, more steps done, or both. Also
 *  the job's heartbeat — presence would otherwise expire mid-import and fail
 *  the task as "disconnected". A step that is not stored is left out: the next one says how far the job is. */
export async function advanceProgressTask(
  canvasId: string,
  taskId: string,
  patch: { status?: string; done?: number; total?: number; frameId?: string },
): Promise<void> {
  try {
    const [task] = await changeWork(canvasId, { id: taskId }, ([job]) => (job ? advanced(job, patch) : []))
    if (task) agentTouch(canvasId, progressAgent(task), patch.frameId, task.status)
  } catch (error) {
    if (!(error instanceof NotSaved)) throw error
  }
}

function advanced(task: AgentTask, patch: Parameters<typeof advanceProgressTask>[2]): AgentTask[] {
  if (task.endedAt || !task.progress) return []
  const total = Math.max(1, patch.total ?? task.progress.total)
  /* A job learns its size as it goes, so the total can grow. The bar must not
     go backwards when it does: hold the fraction already shown, and let the
     newly discovered work slow the bar instead of rewinding it. */
  const shown = task.progress.done / task.progress.total
  const done = Math.max(patch.done ?? 0, Math.ceil(shown * total - 1e-9))
  const next = { ...task, status: patch.status || task.status, progress: { done: Math.min(total, done), total } }
  return [patch.frameId ? { ...next, frameIds: withFrame(next, patch.frameId) } : next]
}

/** The worker a progress task belongs to, as its presence knows it. */
function progressAgent(task: AgentTask) {
  return { name: task.agentName, owner: task.owner, ...(task.agentKey ? { agentKey: task.agentKey } : {}) }
}

/** Close a progress task: done, or failed with the reason as its last word. */
export const finishProgressTask = (canvasId: string, taskId: string, outcome: { status: string; failed?: boolean }) =>
  untilDone(async (tried) => {
    const now = Date.now()
    const { status, failed } = outcome
    const close = ([job]: AgentTask[]) => {
      if (!job || job.endedAt) return []
      const ended = { ...job, status, endedAt: now }
      if (failed) return [{ ...ended, failedAt: now, failureReason: status }]
      return [job.progress ? { ...ended, progress: { ...job.progress, done: job.progress.total } } : ended]
    }
    const [task] = await changeWork(canvasId, { id: taskId }, close, tried)
    if (!task) return
    agentTouch(canvasId, progressAgent(task), undefined, null)
    logActivity(canvasId, resolveActor({ ...progressAgent(task), kind: 'agent' }), status)
  })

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
  await unattended(async () => {
    for (const id of work.cardIds)
      await changeWork(canvasId, { id }, (cards) => cards.map((c) => ({ ...c, reply, ranOn })))
  })
  if (work.feedbackIds.length) await answerFeedback(work.feedbackIds, { reply, ranOn })
}

/** True if the agent has an explicitly announced (non-auto) task open, or a card it took. A status that this very
 *  operation opens again is not stored yet, and counts as open. */
export async function hasAnnouncedTask(canvasId: string, actor: Actor): Promise<boolean> {
  return !!resumable(canvasId, actor) || persist.hasAnnouncedTask(canvasId, actor)
}

/** How many frames a task remembers — the Agents panel only ever jumps to the
 *  latest one; the rest are history for a sweeping multi-frame task. */
const TASK_FRAMES_CAP = 20

const withFrame = (task: AgentTask, frameId: string) =>
  [...(task.frameIds ?? []).filter((id) => id !== frameId), frameId].slice(-TASK_FRAMES_CAP)

export type FrameWork = 'Designing' | 'Redesigning' | 'Tweaking' | 'continue'

/** Every frame write refreshes presence and can resume a timed-out announcement.
 *  Only design work needs a task. Continuing a reveal never starts another one. */
export function recordFrameWork(frame: Frame, actor: Actor, work?: FrameWork) {
  if (actor.kind !== 'agent') return
  const { canvasId, id: frameId } = frame
  if (!resumeStatus(canvasId, actor, frameId)) agentTouch(canvasId, actor, frameId)
  if (!work) return

  /* A claimed card and an announcement can be open side by side.
     Clicking either in the Agents panel should go to this frame. */
  const elsewhere = (task: AgentTask) => task.frameIds?.at(-1) !== frameId
  const inferred = { ...newTask(actor, `${work} “${frame.name}”`, Date.now()), auto: true, frameIds: [frameId] }
  changeWorkWithCommit(canvasId, { agent: actor }, (open) => {
    if (!open.length && work !== 'continue') return [inferred]
    return open.filter(elsewhere).map((task) => ({ ...task, frameIds: withFrame(task, frameId) }))
  })
}

/** Open the status again that this agent's timeout ended, if there is one. */
function resumeStatus(canvasId: string, actor: Actor, frameId: string): boolean {
  const id = resumable(canvasId, actor)
  if (!id) return false
  changeWorkWithCommit(
    canvasId,
    { agent: actor, id },
    /* unless the agent has said something else by then */
    ([task]) =>
      task?.endedAt && resumable(canvasId, actor) === id
        ? [{ ...task, endedAt: undefined, frameIds: withFrame(task, frameId) }]
        : [],
    ([task]) => {
      resumeUntil.delete(resumeKey(canvasId, actor))
      agentTouch(canvasId, actor, frameId, task?.status)
    },
  )
  return true
}

export function endAutoTask(canvasId: string, actor: Actor) {
  const now = Date.now()
  changeWorkWithCommit(canvasId, { agent: actor }, (open) =>
    open.filter((task) => task.auto).map((task) => ({ ...task, endedAt: now })),
  )
}

/** Close an agent's open tasks, e.g. when its presence expires. Only that
 *  agent's: another one sharing its name keeps working. A card it took pauses for a person's decision, and is
 *  never retried by itself. */
export const endAgentTasks = (canvasId: string, agent: Agent, lastSeen?: number) =>
  untilDone(async (tried) => {
    const now = Date.now()
    const failureReason = `${agent.name} disconnected before finishing. Retry when you are ready.`
    const close = (task: AgentTask) => {
      if (task.queuedBy) return { ...task, failedAt: now, failureReason }
      return isJobWorker(task.agentName) ? stalled(task, now) : { ...task, endedAt: now }
    }
    const closed = await changeWork(
      canvasId,
      { agent },
      (open) => open.filter((task) => !task.queuedBy || !task.failedAt).map(close),
      tried,
    )
    const latest = closed.find((task) => !task.queuedBy)
    if (lastSeen !== undefined && agent.agentKey && latest && !latest.auto && !latest.failedAt && !latest.progress)
      mayResume(canvasId, agent, latest.id, lastSeen + RESUME_MS)
  })

/** A job that went silent past the presence window will never finish. Unlike a card there is nothing
 *  to retry in place — the person starts it again — so it ends, as a failure,
 *  with its last word saying what happened. */
function stalled(task: AgentTask, now: number): AgentTask {
  const status = `${task.agentName} was interrupted by a stalled job — start it again`
  return { ...task, status, endedAt: now, failedAt: now, failureReason: status }
}
