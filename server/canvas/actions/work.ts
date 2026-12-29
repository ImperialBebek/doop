import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import { DEFAULT_ROLE_NAME } from '../../../shared/agents.ts'
import { runnerKey, type RunnerPick } from '../../../shared/agentRunner.ts'
import type { AgentTask, ElementComment, TaskFeedback } from '../../../shared/types.ts'
import { canvasRoster, addressee, stageAgent } from './routing.ts'
import { feedbackFor, awaitingOwner } from './feedback.ts'
import { isWaitingCard } from './cards.ts'

/** What waits for a resident agent. */
interface Waiting {
  /** newest first */
  cards: AgentTask[]
  comments: ElementComment[]
  feedback: TaskFeedback[]
}

async function readWaiting(canvasId: string): Promise<Waiting> {
  /* the roster says whose each is */
  await store.open(canvasId)
  const [open, comments, feedback] = await Promise.all([
    persist.readOpenCards(canvasId),
    persist.readWaitingComments(canvasId),
    persist.readWaitingFeedback(canvasId),
  ])
  return { cards: open.filter(isWaitingCard), comments, feedback }
}

/** Distinct resident agents with work waiting, in the order work arrived. */
export async function pendingWorkAgents(canvasId: string): Promise<string[]> {
  const { cards, comments, feedback } = await readWaiting(canvasId)
  const names: string[] = []
  const add = (name: string) => {
    if (!names.includes(name)) names.push(name)
  }
  const roster = await canvasRoster(canvasId)
  /* oldest first so a queue is worked in the order humans filled it */
  for (const card of cards.reverse()) add(stageAgent(card, roster))
  const now = Date.now()
  for (const f of feedback) {
    /* feedback still waiting for the outside agent whose work it is about is
       no resident's yet: addTaskFeedback wakes them when the wait is over */
    if (!awaitingOwner(f, now)) add(addressee(f.targetAgent, roster) ?? DEFAULT_ROLE_NAME)
  }
  for (const c of comments) add(addressee(c.targetAgent, roster) ?? DEFAULT_ROLE_NAME)
  return names
}

/** Of these canvases, the ones where a resident agent may find work: a card, feedback or an agent
 *  comment that waits. Asked without opening them. */
export async function canvasesWithWaitingWork(canvasIds: readonly string[]): Promise<string[]> {
  const waiting = await Promise.all([
    persist.canvasesWithWaitingCards(canvasIds),
    persist.canvasesWithWaitingFeedback(canvasIds),
    persist.canvasesWithWaitingComments(canvasIds),
  ])
  return canvasIds.filter((id) => waiting.some((set) => set.has(id)))
}

/** The oldest claimable item's requester and the connection it asked for. */
export interface NextWork {
  /** '' when the item predates per-user attribution */
  payer: string
  /** the card's pick; absent (and `key` '') for work on the Settings default */
  runner?: RunnerPick
  /** `payer` and the pick together: what one run claims, and what a sweep skips */
  key: string
}

export function workKey(payer: string, runner: RunnerPick | undefined): string {
  return `${payer}\n${runnerKey(runner)}`
}

/**
 * Who pays for the next run, and on what: the account behind the OLDEST piece
 * of work this agent can claim, and the connection that work asked for. A run
 * bills exactly one person and calls one model, so the queue is worked one
 * requester and one connection at a time rather than sweeping several
 * people's work into a single model call on whichever account happened to
 * be found first.
 *
 * `payer` is '' when the oldest item predates per-user attribution (the
 * caller falls back to the canvas owner); the result is undefined when
 * nothing is claimable. `skip` holds work keys already found to have no
 * usable model this sweep, so one stalled requester never blocks everyone
 * behind them.
 */
export async function nextWork(
  canvasId: string,
  agentName: string,
  skip?: ReadonlySet<string>,
): Promise<NextWork | undefined> {
  const { cards, comments, feedback } = await readWaiting(canvasId)
  let oldest: { at: number; work: NextWork } | undefined
  const consider = (at: number, userId: string | undefined, runner: RunnerPick | undefined) => {
    const payer = userId ?? ''
    const key = workKey(payer, runner)
    if (skip?.has(key)) return
    if (!oldest || at < oldest.at) oldest = { at, work: { payer, ...(runner ? { runner } : {}), key } }
  }
  const roster = await canvasRoster(canvasId)
  for (const card of cards) {
    if (stageAgent(card, roster) === agentName) consider(card.startedAt, card.queuedByUserId, card.runner)
  }
  for (const c of comments) {
    if ((addressee(c.targetAgent, roster) ?? DEFAULT_ROLE_NAME) === agentName) consider(c.at, c.fromUserId, undefined)
  }
  const now = Date.now()
  for (const f of feedback) {
    if (feedbackFor(f, { name: agentName }, roster, now)) consider(f.at, f.fromUserId, f.runner)
  }
  return oldest?.work
}
