import { parseCardScope } from '../../../shared/cardScope.ts'
import { nanoid } from 'nanoid'
import { detached } from '../../db/writes/journal.ts'
import * as persist from '../../db/persist.ts'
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
import { broadcast, emitEvent, kickResident, logActivity, resolveActor } from './effects.ts'
import { changeWork, untilDone } from './tasks.ts'
import { pipelineOf, canvasRoster, stageAgent } from './routing.ts'

/* ------------------------------------------------------------------ */
/* Board cards: humans queue work; agents claim it. Same AgentTask     */
/* object — queuedBy set, agentName empty until claimed. They are in   */
/* Postgres only, where each change of a card is one write.            */
/* ------------------------------------------------------------------ */

/** A card's text is the whole prompt the agent gets — never shorten it for
 *  display here; the board clamps long headings visually. The cap only stops
 *  a pasted document from being stored, broadcast and prompted verbatim. */
export const MAX_CARD_CHARS = 4_000

/** Change one card, unless `change` leaves it as it is. Answers the card as it is then. */
async function changeCard(
  canvasId: string,
  cardId: string,
  change: (card: AgentTask) => Partial<AgentTask> | undefined,
  tried?: persist.Tried,
): Promise<{ card?: AgentTask; changed: boolean }> {
  let card: AgentTask | undefined
  const decide = ([found]: AgentTask[]) => {
    card = found?.queuedBy ? found : undefined
    const set = card && change(card)
    return card && set ? [{ ...card, ...set }] : []
  }
  const [changed] = await changeWork(canvasId, { id: cardId }, decide, tried)
  return { card: changed ?? card, changed: !!changed }
}

/* ---- queueing ---- */

export type CardSubmission =
  | { retry: string }
  | { title: string; agents?: unknown; attachments?: unknown; userId: string; scope?: unknown; runner?: unknown }

type CardPlan =
  | { action: 'queue'; card: AgentTask }
  | { action: 'existing'; card: AgentTask }
  | { action: 'retry'; card: AgentTask }

const planFor = (card: AgentTask): CardPlan => ({
  action: card.failedAt && !card.endedAt ? 'retry' : 'existing',
  card,
})

/** What sending this would do, asked before the sender's allowance is spent: start a new card or a paused one again,
 *  or nothing when the card is on the board already. Undefined when there is nothing to send or retry. */
export async function planSubmission(
  canvasId: string,
  from: string,
  input: CardSubmission,
): Promise<CardPlan | undefined> {
  if ('retry' in input) {
    const card = await persist.readTask(canvasId, input.retry)
    return card?.queuedBy ? planFor(card) : undefined
  }
  await store.open(canvasId)
  const card = promptCard(canvasId, from, input)
  if (!card) return undefined
  const sent = (await persist.readOpenCards(canvasId)).find((other) => samePrompt(other, card))
  return sent ? planFor(sent) : { action: 'queue', card }
}

function promptCard(
  canvasId: string,
  from: string,
  { title, agents, attachments, userId, scope, runner }: Extract<CardSubmission, { title: string }>,
): AgentTask | undefined {
  const clean = title.trim().slice(0, MAX_CARD_CHARS)
  if (!clean || !store.getCanvas(canvasId)) return undefined
  const target = parseCardScope(scope, (id) => store.getFrame(id)?.canvasId === canvasId)
  if (!target && scope && typeof scope === 'object' && 'additionalTargets' in scope) return undefined
  const pick = parseRunnerPick(runner)
  /* reference-image frame ids: only frames that actually live on this canvas */
  const refs = (Array.isArray(attachments) ? attachments : [])
    .filter((a): a is string => typeof a === 'string')
    .filter((id, i, arr) => arr.indexOf(id) === i && store.getFrame(id)?.canvasId === canvasId)
    .slice(0, 4)
  return {
    id: nanoid(8),
    agentName: '',
    color: colorFor(from),
    status: clean,
    startedAt: Date.now(),
    queuedBy: from,
    ...(userId ? { queuedByUserId: userId } : {}),
    pipeline: normalizePipeline(agents, canvasRoster(canvasId)),
    stage: 0,
    ...(refs.length > 0 ? { attachments: refs } : {}),
    ...(target ? { scope: target } : {}),
    ...(pick ? { runner: pick } : {}),
  }
}

/** Is it the same request, by the same person, for the same agents? */
const samePrompt = (a: AgentTask, b: AgentTask) =>
  a.queuedBy === b.queuedBy &&
  a.queuedByUserId === b.queuedByUserId &&
  !a.kind &&
  !b.kind &&
  a.status === b.status &&
  pipelineOf(a).join(',') === pipelineOf(b).join(',') &&
  (a.attachments ?? []).join(',') === (b.attachments ?? []).join(',') &&
  JSON.stringify(a.scope ?? null) === JSON.stringify(b.scope ?? null) &&
  runnerKey(a.runner) === runnerKey(b.runner)

/** Do what was planned, unless another send or Retry did meanwhile, while the allowance was being checked. A retry is
 *  for the failure that was seen only. */
export async function startSubmission(
  canvasId: string,
  from: string,
  plan: Exclude<CardPlan, { action: 'existing' }>,
): Promise<CardPlan | undefined> {
  if (plan.action === 'retry') {
    const { card, changed } = await reopenCard(canvasId, plan.card, from)
    return card && { action: changed ? 'retry' : 'existing', card }
  }
  let sent: AgentTask | undefined
  const [card] = await changeWork(canvasId, 'cards', (open) => {
    sent = open.find((other) => samePrompt(other, plan.card))
    return sent ? [] : [plan.card]
  })
  if (!card) return sent && { action: 'existing', card: sent }
  const agents = pipelineOf(card).map((id) => roleName(id, canvasRoster(canvasId)))
  logActivity(
    canvasId,
    resolveActor({ name: from, kind: 'user' }),
    `queued a card for ${agents.join(' → ')}: “${card.status}”`,
  )
  /* the resident agents pick queued cards up instantly (no-op without a key) */
  kickResident(canvasId)
  return { action: 'queue', card }
}

/** Tell the room of a board card that an integration's job stored already. */
export const publishQueuedCard = (canvasId: string, card: AgentTask): void =>
  detached(() => broadcast(canvasId, { type: 'task', task: card }))

/* ---- repo imports ---- */

/** One repo import as board cards: the design-system extraction first (it
 *  becomes the guide the sketches follow), then one sketch card per selected
 *  screen. Structured cards — the resident runner dispatches them straight to
 *  the GitHub sketch runner (server/integrations/githubRecon.ts) instead of the chat agent. */
export interface RepoImportInput {
  connectionId: string
  repo: string
  screens: RepoScreenRef[]
  designSystem: boolean
  /** queue for the requester's own MCP agent, not the Doop Agent */
  outside?: boolean
}

type RepoCardPlan = { kind: RepoCardKind; title: string; payload: RepoCardPayload }

/** What an import adds to these open cards: a screen already waiting or in flight from the same connection is not
 *  queued twice. */
function repoCardsBeside(cards: AgentTask[], input: RepoImportInput): RepoCardPlan[] {
  const open = cards.filter((t) => t.payload?.connectionId === input.connectionId)
  const base: RepoCardPayload = {
    connectionId: input.connectionId,
    repo: input.repo,
    importId: nanoid(8),
    ...(input.outside ? { outside: true as const } : {}),
  }
  const wanted: RepoCardPlan[] = []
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

/** What an import would queue: the route asks BEFORE spending the requester's allowance, so a no-op re-import
 *  costs nothing. */
export const planRepoCards = async (canvasId: string, input: RepoImportInput): Promise<RepoCardPlan[]> =>
  repoCardsBeside(await persist.readOpenCards(canvasId), input)

/** Queue an import's cards. Returns them, oldest first. */
export async function addRepoCards(
  canvasId: string,
  input: RepoImportInput,
  from: string,
  fromUserId: string,
): Promise<AgentTask[]> {
  /* startedAt orders the queue (oldest first), so each card sits one tick after the last */
  const at = Date.now()
  const cards = await changeWork(canvasId, 'cards', (open) =>
    repoCardsBeside(open, input).map(({ title, ...repoCard }, i) => ({
      id: nanoid(8),
      agentName: '',
      color: colorFor(from),
      status: title.slice(0, MAX_CARD_CHARS),
      startedAt: at + i,
      queuedBy: from,
      queuedByUserId: fromUserId,
      pipeline: [DEFAULT_ROLE_ID],
      stage: 0,
      ...repoCard,
    })),
  )
  if (!cards.length) return []
  const sketches = cards.filter((c) => c.kind === 'sketch').length
  const what = [
    cards.some((c) => c.kind === 'design-system') ? 'the design system' : '',
    sketches ? `${sketches} ${sketches === 1 ? 'screen' : 'screens'}` : '',
  ]
    .filter(Boolean)
    .join(' and ')
  logActivity(
    canvasId,
    resolveActor({ name: from, kind: 'user' }),
    `queued ${what} from ${input.repo} for ${input.outside ? 'their own agent' : roleName(DEFAULT_ROLE_ID)}`,
  )
  if (!input.outside) kickResident(canvasId)
  return cards
}

/** A repo card queued for the requester's own MCP agent: no resident claims it. */
export function isOutsideCard(card: AgentTask): boolean {
  return !!card.payload?.outside
}

/** Not taken by an agent, and not stopped or done. */
const isUnclaimed = (card: AgentTask) => !!card.queuedBy && !card.agentName && !card.failedAt && !card.endedAt

/** A card that a resident agent may take. */
export const isWaitingCard = (card: AgentTask) => isUnclaimed(card) && !isOutsideCard(card)

/** Of a canvas's open cards, the outside ones `userId` queued that still wait for an
 *  agent, oldest first: they are that person's, for their own agent alone. */
const waitingOutside = (open: AgentTask[], userId: string) =>
  open.filter((t) => isUnclaimed(t) && isOutsideCard(t) && t.queuedByUserId === userId).reverse()

export const waitingOutsideCards = async (canvasId: string, userId: string | undefined): Promise<AgentTask[]> =>
  userId ? waitingOutside(await persist.readOpenCards(canvasId), userId) : []

/** Does `agent` (connected by `userId`) hold this outside repo card open? */
const holdsOutside = (card: AgentTask, agent: Actor, userId: string) =>
  isOutsideCard(card) &&
  card.queuedByUserId === userId &&
  !card.endedAt &&
  !card.failedAt &&
  !!card.agentName &&
  isAgentsTask(card, agent)

/** The outside repo card `cardId`, when `agent` (connected by `userId`)
 *  holds it open. */
export async function outsideCardOf(
  canvasId: string,
  cardId: string,
  agent: Actor,
  userId: string | undefined,
): Promise<AgentTask | undefined> {
  const card = userId ? await persist.readTask(canvasId, cardId) : undefined
  return card && holdsOutside(card, agent, userId!) ? card : undefined
}

/**
 * An MCP agent connected by `userId` takes the outside repo cards that person
 * queued: the ones it already holds and has not finished, then up to `limit`
 * more from the queue, design systems first (each one grounds the screens of
 * its repo). Oldest first otherwise.
 */
export async function takeOutsideRepoCards(
  canvasId: string,
  agent: Actor,
  userId: string | undefined,
  limit: number,
): Promise<AgentTask[]> {
  if (!userId) return []
  const claim = {
    agentName: agent.name,
    agentKey: agent.agentKey,
    color: colorFor(agent.name),
    claimedAt: Date.now(),
  }
  let held: AgentTask[] = []
  const claimed = await changeWork(canvasId, 'cards', (open) => {
    held = open.filter((card) => holdsOutside(card, agent, userId)).reverse()
    return waitingOutside(open, userId)
      .sort((a, b) => Number(b.kind === 'design-system') - Number(a.kind === 'design-system'))
      .slice(0, Math.max(0, limit - held.length))
      .map((card) => ({ ...card, ...claim }))
  })
  if (claimed.length)
    logActivity(canvasId, agent, `took ${claimed.length} repo import card${claimed.length === 1 ? '' : 's'}`)
  return [...held, ...claimed]
}

/** `userId` connected a Doop Agent plan and imported again: the cards they
 *  queued that still wait for their own agent go to the Doop Agent instead.
 *  Cards an agent already holds, and other people's, stay. Returns how many moved. */
export async function handRepoCardsToDoop(canvasId: string, connectionId: string, userId: string): Promise<number> {
  const moved = await changeWork(canvasId, 'cards', (open) =>
    waitingOutside(open, userId)
      .filter((card) => card.payload?.connectionId === connectionId)
      .map((card) => ({ ...card, payload: { ...card.payload!, outside: undefined } })),
  )
  if (moved.length) kickResident(canvasId)
  return moved.length
}

/* ---- working on them ---- */

/** Cards waiting on THIS agent's stage, claimed by it. A card at another
 *  stage is invisible here — that is what keeps a pipeline in order.
 *  `runner` (a `runnerKey`) narrows the claim to cards sent to one
 *  connection; unset takes them all. */
export function takeQueuedCardsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<AgentTask[]> {
  const claim = { agentName, color: colorFor(agentName), claimedAt: Date.now() }
  return untilDone(async (tried) => {
    await store.open(canvasId)
    const roster = canvasRoster(canvasId)
    const mine = (card: AgentTask) =>
      isWaitingCard(card) &&
      stageAgent(card, roster) === agentName &&
      (payer === undefined || (card.queuedByUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(card.runner) === runner)
    return changeWork(canvasId, 'cards', (open) => open.filter(mine).map((card) => ({ ...card, ...claim })), tried)
  })
}

/** Its end is stored: a run that works on it hears so from the event (`watchCards` in server/agents/resident.ts). */
const sayCompleted = (canvasId: string, card: AgentTask) =>
  detached(() => emitEvent(canvasId, { type: 'task.completed', task: card }))

/** An agent finished its stage: hand the card to the next agent in the
 *  pipeline, or complete it if that was the last one. */
export function advanceCard(canvasId: string, cardId: string, by: Actor): Promise<AgentTask | undefined> {
  return untilDone(async (tried) => {
    /* the roster names the next agent */
    await store.open(canvasId)
    const next = (card: AgentTask) => {
      /* a card stopped while its run went on stays stopped */
      if (card.failedAt || card.endedAt) return undefined
      const stage = (card.stage ?? 0) + 1
      if (stage >= pipelineOf(card).length) return { endedAt: Date.now() }
      return { stage, agentName: '', claimedAt: undefined }
    }
    const { card, changed } = await changeCard(canvasId, cardId, next, tried)
    if (!card || !changed) return card
    if (card.endedAt) sayCompleted(canvasId, card)
    else {
      logActivity(canvasId, by, `handed “${card.status}” to ${stageAgent(card, canvasRoster(canvasId))}`)
      kickResident(canvasId)
    }
    return card
  })
}

export async function completeCard(canvasId: string, cardId: string): Promise<AgentTask | undefined> {
  const { card, changed } = await changeCard(canvasId, cardId, ({ endedAt }) =>
    endedAt ? undefined : { endedAt: Date.now() },
  )
  if (card && changed) sayCompleted(canvasId, card)
  return card
}

/** An unsuccessful card stays paused until a human explicitly retries it.
 *  Failing it again before that retry changes nothing — the first reason
 *  stands, and the failure is announced once. */
export function failCard(canvasId: string, cardId: string, reason: string): Promise<AgentTask | undefined> {
  return untilDone(async (tried) => (await pauseCard(canvasId, cardId, reason, tried)).card)
}

async function pauseCard(canvasId: string, cardId: string, reason: string, tried?: persist.Tried) {
  const pause = ({ endedAt, failedAt }: AgentTask) =>
    endedAt || failedAt ? undefined : { failedAt: Date.now(), failureReason: reason }
  const outcome = await changeCard(canvasId, cardId, pause, tried)
  const { card, changed } = outcome
  if (card && changed) detached(() => emitEvent(canvasId, { type: 'task.failed', task: card, reason }))
  return outcome
}

/** A person stops a card, waiting or mid-run. It pauses like any failed card,
 *  so Retry starts it over. */
export async function stopCard(canvasId: string, cardId: string, by: string): Promise<AgentTask | undefined> {
  const { card, changed } = await pauseCard(canvasId, cardId, `Stopped by ${by}.`)
  if (card && changed)
    logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `stopped a card: “${card.status}”`)
  return card
}

/** Open a paused card again for the next agent, unless it was retried since it was `seen`. */
async function reopenCard(canvasId: string, seen: AgentTask, by: string) {
  const outcome = await changeCard(canvasId, seen.id, ({ endedAt, failedAt }) =>
    endedAt || failedAt !== seen.failedAt
      ? undefined
      : { agentName: '', agentKey: undefined, claimedAt: undefined, failedAt: undefined, failureReason: undefined },
  )
  if (outcome.card && outcome.changed) {
    logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `retried a card: “${outcome.card.status}”`)
    kickResident(canvasId)
  }
  return outcome
}
