import { parseCardScope } from '../../../shared/cardScope.ts'
import { nanoid } from 'nanoid'
import { detached } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import {
  colorFor,
  type Actor,
  type AgentTask,
  type RepoCardKind,
  type RepoCardPayload,
  type RepoScreenRef,
} from '../../../shared/types.ts'
import { isAgentsTask } from '../../../shared/agentIdentity.ts'
import { DEFAULT_ROLE_ID, normalizePipeline, roleName } from '../../../shared/agents.ts'
import { parseRunnerPick, runnerKey } from '../../../shared/agentRunner.ts'
import { broadcast, stored, emitEvent, kickResident, edit, logActivity, resolveActor } from './effects.ts'
import { tasksNow, enqueueCards, fromTasks, onTasks } from './taskLog.ts'
import { pipelineOf, canvasRoster, stageAgent } from './routing.ts'

/* ------------------------------------------------------------------ */
/* Board cards: humans queue work; agents claim it. Same AgentTask     */
/* object — queuedBy set, agentName empty until claimed.               */
/* ------------------------------------------------------------------ */

/** A card's text is the whole prompt the agent gets — never shorten it for
 *  display here; the board clamps long headings visually. The cap only stops
 *  a pasted document from being stored, broadcast and prompted verbatim. */
export const MAX_CARD_CHARS = 4_000

function planQueuedCardNow(
  canvasId: string,
  title: string,
  from: string,
  agents?: unknown,
  attachments?: unknown,
  fromUserId?: string,
  scope?: unknown,
  runner?: unknown,
): CardPlan | undefined {
  const clean = title.trim().slice(0, MAX_CARD_CHARS)
  if (!clean || !store.getCanvas(canvasId)) return undefined
  const pipeline = normalizePipeline(agents, canvasRoster(canvasId))
  const target = parseCardScope(scope, (id) => store.getFrame(id)?.canvasId === canvasId)
  if (!target && scope && typeof scope === 'object' && 'additionalTargets' in scope) return undefined
  const pick = parseRunnerPick(runner)
  /* reference-image frame ids: only frames that actually live on this canvas */
  const refs = (Array.isArray(attachments) ? attachments : [])
    .filter((a): a is string => typeof a === 'string')
    .filter((id, i, arr) => arr.indexOf(id) === i && store.getFrame(id)?.canvasId === canvasId)
    .slice(0, 4)
  const list = tasksNow(canvasId)
  const duplicate = list.find(
    (t) =>
      t.queuedBy === from &&
      t.queuedByUserId === fromUserId &&
      !t.kind &&
      !t.endedAt &&
      t.status === clean &&
      pipelineOf(t).join(',') === pipeline.join(',') &&
      (t.attachments ?? []).join(',') === refs.join(',') &&
      JSON.stringify(t.scope ?? null) === JSON.stringify(target ?? null) &&
      runnerKey(t.runner) === runnerKey(pick),
  )
  if (duplicate) return planRetry(duplicate)
  const card: AgentTask = {
    id: nanoid(8),
    agentName: '',
    color: colorFor(from),
    status: clean,
    startedAt: Date.now(),
    queuedBy: from,
    ...(fromUserId ? { queuedByUserId: fromUserId } : {}),
    pipeline,
    stage: 0,
    ...(refs.length > 0 ? { attachments: refs } : {}),
    ...(target ? { scope: target } : {}),
    ...(pick ? { runner: pick } : {}),
  }
  return { action: 'queue', card }
}

export type CardSubmission =
  | { retry: string }
  | { title: string; agents?: unknown; attachments?: unknown; userId: string; scope?: unknown; runner?: unknown }

type CardPlan =
  | { action: 'queue'; card: AgentTask }
  | { action: 'existing'; card: AgentTask }
  | { action: 'retry'; card: AgentTask; failedAt: number }

function planRetry(card: AgentTask): CardPlan {
  return card.failedAt && !card.endedAt
    ? { action: 'retry', card, failedAt: card.failedAt }
    : { action: 'existing', card }
}

function startCardNow(canvasId: string, plan: CardPlan, from: string) {
  const { card } = plan
  if (plan.action === 'existing') return card
  if (plan.action === 'retry') return retryCardNow(canvasId, card.id, from)
  const clean = card.status
  const pipeline = pipelineOf(card)
  enqueueCards(canvasId, [card])
  stored.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  logActivity(
    canvasId,
    resolveActor({ name: from, kind: 'user' }),
    `queued a card for ${pipeline.map((id) => roleName(id, canvasRoster(canvasId))).join(' → ')}: “${clean}”`,
  )
  /* the resident agents pick queued cards up instantly (no-op without a key) */
  kickResident(canvasId)
  return card
}

/** Publish a board card already committed by a durable integration job: outside any operation,
 *  whose undo would take a card that is stored off the board. */
export const publishQueuedCard = fromTasks((canvasId: string, card: AgentTask): void => {
  if (tasksNow(canvasId).some((task) => task.id === card.id)) return
  detached(() => {
    enqueueCards(canvasId, [card])
    broadcast(canvasId, { type: 'task', task: card })
  })
})

/** One repo import as board cards: the design-system extraction first (it
 *  becomes the guide the sketches follow), then one sketch card per selected
 *  screen. Structured cards — the resident runner dispatches them straight to
 *  the GitHub sketch runner (server/integrations/githubRecon.ts) instead of the chat agent.
 *  A screen already queued or in flight from the same connection is not
 *  queued twice. Returns the cards, oldest first. */
export interface RepoImportInput {
  connectionId: string
  repo: string
  screens: RepoScreenRef[]
  designSystem: boolean
  /** queue for the requester's own MCP agent, not the Doop Agent */
  outside?: boolean
}

/** What an import would queue, after removing screens already waiting or in
 *  flight from the same connection. Pure — the route checks this BEFORE
 *  spending the requester's allowance, so a no-op re-import costs nothing. */
function planRepoCardsNow(
  canvasId: string,
  input: RepoImportInput,
): { kind: RepoCardKind; title: string; payload: RepoCardPayload }[] {
  if (!store.getCanvas(canvasId)) return []
  const list = tasksNow(canvasId)
  const open = list.filter((t) => t.queuedBy && !t.endedAt && t.payload?.connectionId === input.connectionId)
  const importId = nanoid(8)
  const base: RepoCardPayload = {
    connectionId: input.connectionId,
    repo: input.repo,
    importId,
    ...(input.outside ? { outside: true as const } : {}),
  }
  const wanted: { kind: RepoCardKind; title: string; payload: RepoCardPayload }[] = []
  if (input.designSystem && !open.some((t) => t.kind === 'design-system'))
    wanted.push({ kind: 'design-system', title: `Design system of ${input.repo}`, payload: base })
  for (const screen of input.screens) {
    const queued = open.some(
      (t) =>
        t.kind === 'sketch' &&
        t.payload?.screen?.sourcePath === screen.sourcePath &&
        t.payload.screen.kind === screen.kind,
    )
    if (!queued) wanted.push({ kind: 'sketch', title: screen.title, payload: { ...base, screen } })
  }
  return wanted
}

function addRepoCardsNow(canvasId: string, input: RepoImportInput, from: string, fromUserId: string): AgentTask[] {
  const wanted = planRepoCardsNow(canvasId, input)
  if (!wanted.length) return []
  const actor = resolveActor({ name: from, kind: 'user' })
  const cards: AgentTask[] = []
  /* startedAt orders the queue (oldest first); a shared timestamp would leave
     the order to Map iteration, so each card sits one tick after the last */
  const at = Date.now()
  wanted.forEach((w, i) => {
    const card: AgentTask = {
      id: nanoid(8),
      agentName: '',
      color: colorFor(from),
      status: w.title.slice(0, MAX_CARD_CHARS),
      startedAt: at + i,
      queuedBy: from,
      queuedByUserId: fromUserId,
      pipeline: [DEFAULT_ROLE_ID],
      stage: 0,
      kind: w.kind,
      payload: w.payload,
    }
    stored.saveTask(canvasId, card)
    broadcast(canvasId, { type: 'task', task: card })
    cards.push(card)
  })
  enqueueCards(canvasId, cards)
  if (cards.length) {
    const sketches = cards.filter((c) => c.kind === 'sketch').length
    const what = [
      cards.some((c) => c.kind === 'design-system') ? 'the design system' : '',
      sketches ? `${sketches} ${sketches === 1 ? 'screen' : 'screens'}` : '',
    ]
      .filter(Boolean)
      .join(' and ')
    logActivity(
      canvasId,
      actor,
      `queued ${what} from ${input.repo} for ${input.outside ? 'their own agent' : roleName(DEFAULT_ROLE_ID)}`,
    )
    if (!input.outside) kickResident(canvasId)
  }
  return cards
}

/** A repo card queued for the requester's own MCP agent: no resident claims it. */
export function isOutsideCard(card: AgentTask): boolean {
  return !!card.payload?.outside
}

/** The outside repo cards `userId` queued on a canvas that still wait for an
 *  agent, oldest first: they are that person's, for their own agent alone. */
function waitingOutsideCardsNow(canvasId: string, userId: string | undefined): AgentTask[] {
  if (!userId) return []
  return tasksNow(canvasId)
    .filter(
      (t) => t.queuedBy && isOutsideCard(t) && t.queuedByUserId === userId && !t.agentName && !t.failedAt && !t.endedAt,
    )
    .reverse()
}

/** The outside repo card `cardId`, when `agent` (connected by `userId`)
 *  holds it open. */
function outsideCardOfNow(
  canvasId: string,
  cardId: string,
  agent: Actor,
  userId: string | undefined,
): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy && isOutsideCard(t))
  if (!card || card.endedAt || card.failedAt || !userId || card.queuedByUserId !== userId) return undefined
  return card.agentName && isAgentsTask(card, agent) ? card : undefined
}

/**
 * An MCP agent connected by `userId` takes the outside repo cards that person
 * queued: the ones it already holds and has not finished, then up to `limit`
 * more from the queue, design systems first (each one grounds the screens of
 * its repo). Oldest first otherwise.
 */
function takeOutsideRepoCardsNow(
  canvasId: string,
  agent: Actor,
  userId: string | undefined,
  limit: number,
): AgentTask[] {
  if (!userId) return []
  const list = tasksNow(canvasId)
  const held = list
    .filter(
      (t) =>
        t.queuedBy &&
        isOutsideCard(t) &&
        t.queuedByUserId === userId &&
        !t.endedAt &&
        !t.failedAt &&
        t.agentName &&
        isAgentsTask(t, agent),
    )
    .reverse()
  const waiting = waitingOutsideCardsNow(canvasId, userId).sort(
    (a, b) => Number(b.kind === 'design-system') - Number(a.kind === 'design-system') || a.startedAt - b.startedAt,
  )
  const claimed = waiting.slice(0, Math.max(0, limit - held.length))
  for (const c of claimed) {
    edit(c).agentName = agent.name
    if (agent.agentKey) c.agentKey = agent.agentKey
    else delete c.agentKey
    c.color = colorFor(agent.name)
    c.claimedAt = Date.now()
    stored.saveTask(canvasId, c)
    broadcast(canvasId, { type: 'task', task: c })
  }
  if (claimed.length)
    logActivity(canvasId, agent, `took ${claimed.length} repo import card${claimed.length === 1 ? '' : 's'}`)
  return [...held, ...claimed]
}

/** `userId` connected a Doop Agent plan and imported again: the cards they
 *  queued that still wait for their own agent go to the Doop Agent instead.
 *  Cards an agent already holds, and other people's, stay. Returns how many moved. */
function handRepoCardsToDoopNow(canvasId: string, connectionId: string, userId: string): number {
  const moved = waitingOutsideCardsNow(canvasId, userId).filter((c) => c.payload?.connectionId === connectionId)
  for (const c of moved) {
    const { outside: _outside, ...payload } = c.payload!
    edit(c).payload = payload
    stored.saveTask(canvasId, c)
    broadcast(canvasId, { type: 'task', task: c })
  }
  if (moved.length) kickResident(canvasId)
  return moved.length
}

/** Cards waiting on THIS agent's stage, claimed by it. A card at another
 *  stage is invisible here — that is what keeps a pipeline in order. */
/** `runner` (a `runnerKey`) narrows the claim to cards sent to one
 *  connection; unset takes them all. */
function takeQueuedCardsForNow(canvasId: string, agentName: string, payer?: string, runner?: string): AgentTask[] {
  const roster = canvasRoster(canvasId)
  const pending = tasksNow(canvasId).filter(
    (t) =>
      t.queuedBy &&
      !t.agentName &&
      !t.failedAt &&
      !t.endedAt &&
      !isOutsideCard(t) &&
      stageAgent(t, roster) === agentName &&
      (payer === undefined || (t.queuedByUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(t.runner) === runner),
  )
  for (const c of pending) {
    edit(c).agentName = agentName
    c.color = colorFor(agentName)
    c.claimedAt = Date.now()
    stored.saveTask(canvasId, c)
    broadcast(canvasId, { type: 'task', task: c })
  }
  return pending
}

/** An agent finished its stage: hand the card to the next agent in the
 *  pipeline, or complete it if that was the last one. */
function advanceCardNow(canvasId: string, cardId: string, by: Actor): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy)
  /* a card stopped while its run went on stays stopped */
  if (!card || card.endedAt || card.failedAt) return card
  const pipeline = pipelineOf(card)
  const next = (card.stage ?? 0) + 1
  if (next >= pipeline.length) return completeCardNow(canvasId, cardId)

  edit(card).stage = next
  card.agentName = ''
  delete card.claimedAt
  delete card.failedAt
  delete card.failureReason
  stored.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  logActivity(canvasId, by, `handed “${card.status}” to ${roleName(pipeline[next], canvasRoster(canvasId))}`)
  kickResident(canvasId)
  return card
}

function completeCardNow(canvasId: string, cardId: string): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt) return card
  edit(card).endedAt = Date.now()
  stored.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  emitEvent(canvasId, { type: 'task.completed', task: card })
  return card
}

/** An unsuccessful card stays paused until a human explicitly retries it.
 *  Failing it again before that retry changes nothing — the first reason
 *  stands, and the failure is announced once. */
function failCardNow(canvasId: string, cardId: string, reason: string): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt || card.failedAt) return card
  edit(card).failedAt = Date.now()
  card.failureReason = reason
  stored.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  emitEvent(canvasId, { type: 'task.failed', task: card, reason })
  /* a run whose every card is now failed lets go of its model call at once */
  kickResident(canvasId, 'onCardStopped')
  return card
}

/** A person stops a card, waiting or mid-run. It pauses like any failed card,
 *  so Retry starts it over. */
function stopCardNow(canvasId: string, cardId: string, by: string): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt || card.failedAt) return card
  failCardNow(canvasId, cardId, `Stopped by ${by}.`)
  logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `stopped a card: “${card.status}”`)
  return card
}

function retryCardNow(canvasId: string, cardId: string, by: string): AgentTask | undefined {
  const card = tasksNow(canvasId).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt) return card
  if (!card.failedAt) return card
  edit(card).agentName = ''
  delete card.agentKey
  delete card.claimedAt
  delete card.failedAt
  delete card.failureReason
  stored.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `retried a card: “${card.status}”`)
  kickResident(canvasId)
  return card
}

function planSubmissionNow(canvasId: string, from: string, input: CardSubmission): CardPlan | undefined {
  if ('retry' in input) {
    const card = tasksNow(canvasId).find((t) => t.id === input.retry && t.queuedBy)
    return card && planRetry(card)
  }
  const { title, agents, attachments, userId, scope, runner } = input
  return planQueuedCardNow(canvasId, title, from, agents, attachments, userId, scope, runner)
}

export const planSubmission = fromTasks(planSubmissionNow)

/** Recheck and start synchronously. A concurrent send or Retry may have won while
 *  the allowance was being checked. Only retry the specific failure we saw. */
export const startSubmission = onTasks(
  (
    canvasId: string,
    from: string,
    input: CardSubmission,
    approved: Exclude<CardPlan, { action: 'existing' }>,
  ): CardPlan | undefined => {
    const current = planSubmissionNow(canvasId, from, input)
    if (!current || current.action === 'existing') return current
    if (
      approved.action === 'retry' &&
      (current.action !== 'retry' || current.card.id !== approved.card.id || current.failedAt !== approved.failedAt)
    )
      return { action: 'existing', card: approved.card }
    if (approved.action === 'queue' && current.action === 'retry') return { action: 'existing', card: current.card }
    startCardNow(canvasId, current, from)
    return current
  },
)

export const addQueuedCard = onTasks((...args: Parameters<typeof planQueuedCardNow>) => {
  const plan = planQueuedCardNow(...args)
  return plan && startCardNow(args[0], plan, args[2])
})
export const planRepoCards = fromTasks(planRepoCardsNow)
export const addRepoCards = onTasks(addRepoCardsNow)
export const waitingOutsideCards = fromTasks(waitingOutsideCardsNow)
export const outsideCardOf = fromTasks(outsideCardOfNow)
export const takeOutsideRepoCards = onTasks(takeOutsideRepoCardsNow)
export const handRepoCardsToDoop = onTasks(handRepoCardsToDoopNow)
export const takeQueuedCardsFor = onTasks(takeQueuedCardsForNow)
export const advanceCard = onTasks(advanceCardNow)
export const completeCard = onTasks(completeCardNow)
export const failCard = onTasks(failCardNow)
export const stopCard = onTasks(stopCardNow)
export const retryCard = onTasks(retryCardNow)
