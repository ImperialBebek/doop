import { and, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import { storable } from '../../../shared/storableText.ts'
import type { Actor, AgentTask } from '../../../shared/types.ts'
import { answered } from '../guardedPool.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'
import { holdCanvas } from './canvases.ts'
import { LOG_CAP } from './logCap.ts'
import { repoCardFields, taskFromRow, taskRow } from './taskRows.ts'

/* Tasks (cards, what an agent says it works on, a job's progress) are never in memory: a change reads what is there,
   locked, and stores what it becomes. */

/** What a change is about: an agent's open tasks, the cards it took among them; one task, open or not; or every open
 *  card of the canvas, taken or not. Newest first. Changes of one agent's go one after the other, and so do those of
 *  the canvas's cards. */
export type WorkOf =
  | { agent: Pick<Actor, 'name' | 'agentKey'>; id?: string }
  | { agent?: undefined; id: string }
  | 'cards'

/** What to store, given the work as it is: what changed of it, and what is new. It may be asked twice. */
export type DecideWork = (work: AgentTask[]) => AgentTask[]

/** What the last try of a change stored, and in which transaction. It may have landed though its answer got lost: the
 *  next try asks Postgres, and then answers the same instead of deciding again. */
export interface Tried {
  transaction?: string
  tasks?: AgentTask[]
}

/** What a change stored, and the same tasks as they are: others may have changed them since, when its answer got lost. */
export interface ChangedWork {
  stored: AgentTask[]
  now: AgentTask[]
}

const agentsTasks = (canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>) =>
  and(
    eq(t.tasks.canvasId, canvasId),
    isNull(t.tasks.endedAt),
    eq(sql`coalesce(${t.tasks.agentKey}, ${t.tasks.agentName})`, agentKeyOf(agent)),
  )

const oneTask = (canvasId: string, id: string) => and(eq(t.tasks.id, id), eq(t.tasks.canvasId, canvasId))

const openCards = (canvasId: string) =>
  and(eq(t.tasks.canvasId, canvasId), isNull(t.tasks.endedAt), isNotNull(t.tasks.queuedBy))

type WorkTx = Pick<Db, 'select' | 'insert' | 'execute'>

async function changeWorkIn(
  tx: WorkTx,
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  tried: Tried,
): Promise<ChangedWork> {
  const { agent, id } = of === 'cards' ? {} : of
  const line = of === 'cards' ? 'cards' : agent && `agent:${agentKeyOf(agent)}`
  /* calls come side by side: without this, two that each find nothing open would both add a task */
  if (line) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`work:${canvasId}:${line}`}))`)
  const those = id ? oneTask(canvasId, id) : agent ? agentsTasks(canvasId, agent) : openCards(canvasId)
  const work = await tx.select().from(t.tasks).where(those).orderBy(desc(t.tasks.startedAt)).for('update')
  /* the last try held the same locks, so it is over by now (a new task has none, but keeps its id) */
  if (tried.tasks && tried.transaction && (await landed(tx, tried.transaction))) {
    const ids = tried.tasks.map(({ id }) => id)
    const rows = await tx.select().from(t.tasks).where(inArray(t.tasks.id, ids)).for('update')
    const now = new Map(rows.map((row) => [row.id, taskFromRow(row)]))
    return { stored: tried.tasks, now: ids.flatMap((taskId) => now.get(taskId) ?? []) }
  }
  const changed: AgentTask[] = []
  for (const task of decide(work.map(taskFromRow))) {
    const row = storable(taskRow(canvasId, task))
    const [saved] = await tx
      .insert(t.tasks)
      .values(row)
      .onConflictDoUpdate({ target: t.tasks.id, set: row })
      .returning({ ...getTableColumns(t.tasks), transaction: sql<string>`pg_current_xact_id()::text` })
    if (!saved) continue
    changed.push(taskFromRow(saved))
    tried.transaction = saved.transaction
  }
  tried.tasks = changed
  return { stored: changed, now: changed }
}

/** Store a new card in the caller's transaction, beside the row that waits for it (Slack, Linear, automations). */
export async function insertCardIn(tx: Pick<Db, 'insert'>, canvasId: string, card: AgentTask): Promise<void> {
  await tx.insert(t.tasks).values(storable(taskRow(canvasId, card)))
}

/** Fail the cards among these that are still open, in the caller's transaction. */
export async function failCardsIn(tx: Pick<Db, 'update'>, ids: string[], failureReason: string): Promise<void> {
  await tx
    .update(t.tasks)
    .set({ failedAt: Date.now(), failureReason })
    .where(and(inArray(t.tasks.id, ids), isNull(t.tasks.endedAt)))
}

async function landed(tx: WorkTx, transaction: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`select pg_xact_status(${transaction}::xid8) as status`)
  return rows[0]?.status === 'committed'
}

/** Change tasks, unless the canvas is deleted. Without an answer it is tried once more; who goes on trying after that
 *  hands in the same `tried` each time. */
export async function changeWork(
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  tried: Tried = {},
): Promise<ChangedWork> {
  const change = () =>
    db.transaction(async (tx) =>
      (await holdCanvas(tx, canvasId)) ? changeWorkIn(tx, canvasId, of, decide, tried) : { stored: [], now: [] },
    )
  try {
    return await change()
  } catch (error) {
    if (answered(error)) throw error
    return change()
  }
}

/** `changeWork` as part of an operation's commit; `changed` hears what was stored. */
export function changeWorkWith(
  rows: RowBatch,
  canvasId: string,
  of: WorkOf,
  decide: DecideWork,
  changed: (work: ChangedWork) => void,
) {
  const tried: Tried = {}
  rows.inSteps(async (tx) => changed(await changeWorkIn(tx, canvasId, of, decide, tried)))
}

/** Has the agent said what it works on, or taken a card, and not finished it? */
export async function hasAnnouncedTask(canvasId: string, agent: Pick<Actor, 'name' | 'agentKey'>): Promise<boolean> {
  const announced = and(agentsTasks(canvasId, agent), eq(t.tasks.auto, false))
  return (await db.select({ id: t.tasks.id }).from(t.tasks).where(announced).limit(1)).length > 0
}

/* Tasks are read when they are asked for, never at boot. What a restart left half done is settled in the table first (settleInterruptedWork). */

/** A canvas's newest tasks (and every card not finished, however old: the cap bounds
 *  history, never open work), newest first. */
export async function readTasks(canvasId: string): Promise<AgentTask[]> {
  const [newest, cards] = await Promise.all([
    db.select().from(t.tasks).where(eq(t.tasks.canvasId, canvasId)).orderBy(desc(t.tasks.startedAt)).limit(LOG_CAP),
    db.select().from(t.tasks).where(openCards(canvasId)),
  ])
  const ids = new Set(newest.map((row) => row.id))
  const older = cards.filter((row) => !ids.has(row.id)).sort((a, b) => b.startedAt - a.startedAt)
  return [...newest, ...older].map(taskFromRow)
}

export async function readTask(canvasId: string, id: string): Promise<AgentTask | undefined> {
  const [row] = await db.select().from(t.tasks).where(oneTask(canvasId, id))
  return row && taskFromRow(row)
}

/** A canvas's cards that are not finished, newest first. */
export async function readOpenCards(canvasId: string): Promise<AgentTask[]> {
  return (await db.select().from(t.tasks).where(openCards(canvasId)).orderBy(desc(t.tasks.startedAt))).map(taskFromRow)
}

/** The canvas a task is on, from its row. */
export async function taskCanvasId(taskId: string): Promise<string | undefined> {
  const [row] = await db.select({ canvasId: t.tasks.canvasId }).from(t.tasks).where(eq(t.tasks.id, taskId))
  return row?.canvasId
}

/** An agent that worked on a canvas: the user whose token it connected under, and when it last
 *  started a task there. */
export interface CanvasAgent {
  name: string
  owner: string | undefined
  lastAt: number
}

/** For the home list, per canvas: the agents that worked on it among its newest tasks, most recent first, and its
 *  unfinished tasks. */
export async function readAgentWork(
  canvasIds: readonly string[],
): Promise<Map<string, { agents: CanvasAgent[]; active: AgentTask[] }>> {
  const work = new Map(canvasIds.map((id) => [id, { agents: [] as CanvasAgent[], active: [] as AgentTask[] }]))
  if (!canvasIds.length) return work
  const ids = sql.join(
    canvasIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const [agentRows, openRows] = await Promise.all([
    /* each canvas's newest tasks through (canvas_id, started_at): never its whole history */
    db.execute(sql`
      select n.canvas_id, n.agent_name, n.owner, max(n.started_at) as last_at
      from canvases c
      cross join lateral (
        select canvas_id, agent_name, owner, started_at from tasks
        where tasks.canvas_id = c.id order by tasks.started_at desc limit ${LOG_CAP}
      ) n
      where c.id in (${ids}) and n.agent_name <> ''
      group by n.canvas_id, n.agent_name, n.owner
      order by last_at desc`),
    /* through tasks_open_idx: unfinished tasks are a handful */
    db
      .select()
      .from(t.tasks)
      .where(and(inArray(t.tasks.canvasId, [...canvasIds]), isNull(t.tasks.endedAt), isNull(t.tasks.failedAt)))
      .orderBy(desc(t.tasks.startedAt)),
  ])
  for (const row of openRows) work.get(row.canvasId)?.active.push(taskFromRow(row))
  for (const row of (agentRows as unknown as { rows: Record<string, unknown>[] }).rows) {
    const agents = work.get(String(row.canvas_id))?.agents
    const name = String(row.agent_name)
    /* one entry per name, under the owner it last worked for */
    if (!agents || agents.some((seen) => seen.name === name)) continue
    agents.push({ name, owner: row.owner == null ? undefined : String(row.owner), lastAt: Number(row.last_at) })
  }
  return work
}

/** Canvases with an unfinished task: the ones a Live Activity can follow. */
export async function canvasesWithOpenTasks(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ canvasId: t.tasks.canvasId })
    .from(t.tasks)
    .where(and(isNull(t.tasks.endedAt), isNull(t.tasks.failedAt)))
  return new Set(rows.map((row) => row.canvasId))
}

/** Of these canvases (every canvas, when not given), the ones with a card no agent has
 *  claimed yet that a resident agent may pick up: not a repo card queued for the person's own
 *  agent (`payload.outside`). */
export async function canvasesWithWaitingCards(canvasIds?: readonly string[]): Promise<Set<string>> {
  if (canvasIds && !canvasIds.length) return new Set()
  const rows = await db
    .select({ canvasId: t.tasks.canvasId, kind: t.tasks.kind, payload: t.tasks.payload })
    .from(t.tasks)
    .where(
      and(
        isNull(t.tasks.endedAt),
        isNull(t.tasks.failedAt),
        isNotNull(t.tasks.queuedBy),
        eq(t.tasks.agentName, ''),
        canvasIds ? inArray(t.tasks.canvasId, [...canvasIds]) : undefined,
      ),
    )
  return new Set(
    rows.filter((row) => !repoCardFields(row.kind, row.payload).payload?.outside).map((row) => row.canvasId),
  )
}
