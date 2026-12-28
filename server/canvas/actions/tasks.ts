import { nanoid } from 'nanoid'
import { agentKeyOf, isAgentsTask } from '../../../shared/agentIdentity.ts'
import { isJobWorker } from '../../../shared/agents.ts'
import { atCommitOn, storeRow, unattended } from '../../db/writes/journal.ts'
import { NotSaved } from '../../db/writes/notSaved.ts'
import * as persist from '../../db/persist.ts'
import type { Actor, AgentTask, Frame } from '../../../shared/types.ts'
import { agentTouch, broadcast, stored, edit, logActivity, resolveActor, storeNow } from './effects.ts'
import { answerFeedback } from './feedback.ts'
import { tasksNow, fromTasks, onTasks } from './taskLog.ts'

/* What an agent says it works on is a task: a new status completes the one before, so the Agents panel shows a history
   of its work. A server-side job (an import) has one too, with a bar that fills. They are in Postgres only, and a change
   is one write there. Cards are tasks as well, but are still changed in memory (taskLog.ts). */

type Agent = Pick<Actor, 'name' | 'agentKey'>

const tell = (canvasId: string, tasks: AgentTask[]) => {
  for (const task of tasks) broadcast(canvasId, { type: 'task', task })
}

/** Change what an agent works on at once, and tell the room. Answers what was stored. */
async function changeWork(canvasId: string, of: persist.WorkOf, decide: persist.DecideWork): Promise<AgentTask[]> {
  const write = async () => (await persist.changeWork(canvasId, of, decide)).map((task) => ({ canvasId, task }))
  const changed = await storeNow('tasks', write, ({ task }) => ({ type: 'task', task }))
  return changed.map(({ task }) => task)
}

/** `changeWork` as part of the operation that changes a frame: stored with it, and undone with it. */
function changeWorkWithCommit(
  canvasId: string,
  of: persist.WorkOf,
  decide: persist.DecideWork,
  then: (changed: AgentTask[]) => void = () => {},
) {
  let changed: AgentTask[] = []
  storeRow(canvasId, (rows) =>
    persist.changeWorkWith(rows, canvasId, of, decide, (tasks) => {
      /* a commit whose answer got lost is made again, and finds nothing left to change */
      if (tasks.length) changed = tasks
    }),
  )
  atCommitOn(canvasId, () => () => {
    then(changed)
    tell(canvasId, changed)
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
  return unattended(async () => {
    agentTouch(canvasId, actor, undefined, clean || null)
    resumeUntil.delete(resumeKey(canvasId, actor))
    const changed = await changeWork(canvasId, { agent: actor }, (open) => {
      const [latest] = open
      /* stored by a try before this one, whose answer got lost */
      if (next && latest?.id === next.id) return [latest]
      /* A matching inferred task is now the agent's own announcement. */
      if (latest?.status === clean) return latest.auto || failure ? [{ ...latest, auto: undefined, ...failure }] : []
      const ended = open.map((task) => ({ ...task, endedAt: now }))
      if (!next) return ended
      const runStartedAt = latest && (latest.runStartedAt ?? latest.startedAt)
      return [...ended, { ...next, ...(runStartedAt ? { runStartedAt } : {}) }]
    })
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
  unattended(async () => {
    const now = Date.now()
    const { status, failed } = outcome
    const [task] = await changeWork(canvasId, { id: taskId }, ([job]) => {
      if (!job || job.endedAt) return []
      const ended = { ...job, status, endedAt: now }
      if (failed) return [{ ...ended, failedAt: now, failureReason: status }]
      return [job.progress ? { ...ended, progress: { ...job.progress, done: job.progress.total } } : ended]
    })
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
  await answerCards(canvasId, work.cardIds, { reply, ranOn })
  if (work.feedbackIds.length) await answerFeedback(work.feedbackIds, { reply, ranOn })
}

/** Change these cards in memory; they are stored with the operation's commit. */
function changeCards(canvasId: string, cards: AgentTask[], change: (card: AgentTask) => Partial<AgentTask>) {
  for (const card of cards) {
    Object.assign(edit(card), change(card))
    stored.saveTask(canvasId, card)
  }
  tell(canvasId, cards)
}

const openCardsOf = (canvasId: string, agent: Agent) =>
  tasksNow(canvasId).filter((card) => isAgentsTask(card, agent) && !card.endedAt)

const answerCards = onTasks((canvasId: string, cardIds: string[], answer: { reply: string; ranOn: string }) => {
  const cards = tasksNow(canvasId).filter(({ id }) => cardIds.includes(id))
  changeCards(canvasId, cards, () => answer)
})

/** True if the agent has an explicitly announced (non-auto) task open, or a card it took. What this very operation did
 *  is not stored yet: a card it took is in memory, and a status it opens again counts as open. */
export async function hasAnnouncedTask(canvasId: string, actor: Actor): Promise<boolean> {
  if (resumable(canvasId, actor) || (await hasCard(canvasId, actor))) return true
  return persist.hasAnnouncedTask(canvasId, actor)
}

const hasCard = fromTasks((canvasId: string, agent: Agent) => openCardsOf(canvasId, agent).length > 0)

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
  const noted = (task: AgentTask) => ({ frameIds: withFrame(task, frameId) })
  const cards = openCardsOf(canvasId, actor)
  changeCards(canvasId, cards.filter(elsewhere), noted)
  const inferred = { ...newTask(actor, `${work} “${frame.name}”`, Date.now()), auto: true, frameIds: [frameId] }
  changeWorkWithCommit(canvasId, { agent: actor }, (open) => {
    if (!open.length && !cards.length && work !== 'continue') return [inferred]
    return open.filter(elsewhere).map((task) => ({ ...task, ...noted(task) }))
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
 *  agent's: another one sharing its name keeps working. */
export const endAgentTasks = (canvasId: string, agent: Agent, lastSeen?: number) =>
  unattended(async () => {
    const now = Date.now()
    await pauseCards(canvasId, agent, now)
    const ended = await changeWork(canvasId, { agent }, (open) =>
      open.map((task) => (isJobWorker(task.agentName) ? stalled(task, now) : { ...task, endedAt: now })),
    )
    const [latest] = ended
    if (lastSeen !== undefined && agent.agentKey && latest && !latest.auto && !latest.failedAt && !latest.progress)
      mayResume(canvasId, agent, latest.id, lastSeen + RESUME_MS)
  })

/* Interrupted cards pause for a human decision; never auto-retry. */
const pauseCards = onTasks((canvasId: string, agent: Agent, now: number) => {
  const running = openCardsOf(canvasId, agent).filter((card) => !card.failedAt)
  const failureReason = `${agent.name} disconnected before finishing. Retry when you are ready.`
  changeCards(canvasId, running, () => ({ failedAt: now, failureReason }))
})

/** A job that went silent past the presence window will never finish. Unlike a card there is nothing
 *  to retry in place — the person starts it again — so it ends, as a failure,
 *  with its last word saying what happened. */
function stalled(task: AgentTask, now: number): AgentTask {
  const status = `${task.agentName} was interrupted by a stalled job — start it again`
  return { ...task, status, endedAt: now, failedAt: now, failureReason: status }
}
