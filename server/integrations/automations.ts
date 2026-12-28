import express from 'express'
import { and, desc, eq, inArray, isNotNull, lte, ne } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../db/index.ts'
import { automationApprovals, automationRuns, automations, tasks } from '../db/schema.ts'
import { detached } from '../db/writes/journal.ts'
import { NO_PAGES, store } from '../canvas/store.ts'
import * as actions from '../canvas/actions.ts'
import * as allowance from '../workspaces/allowance.ts'
import * as meta from './meta.ts'
import { AutomationPullError } from './automationPullError.ts'
import { extensions, type AutomationWatchReading } from '../extensions.ts'
import { canvasesHeld } from '../workspaces/access.ts'
import { getUserName, isBanned } from '../accounts/auth.ts'
import { normalizePipeline, roleName } from '../../shared/agents.ts'
import { rosterFor } from '../workspaces/customAgents.ts'
import type { AgentTask } from '../../shared/types.ts'
import { env } from '../env.ts'
import {
  MAX_NAME,
  MAX_STEPS,
  automationQueuedBy,
  incompleteReason,
  nextRunAt,
  normalizeSchedule,
  narrowStepRoles,
  normalizeSteps,
  normalizeTrigger,
  type ApprovedSource,
  type AutomationRunState,
  type Automation,
  type AutomationRun,
  type Step,
  triggerMatchesStatus,
  type WatchTrigger,
} from '../../shared/automations.ts'
import { POSTHOG_WATCH_INTERVAL_MS } from '../../shared/posthogAutomation.ts'
import { frameStatusOf, isReopened } from '../../shared/frameStatuses.ts'

/** Workflows share one durable runner for schedules and design approvals.
 * Approval receipts prevent duplicate dispatch after restarts or log pruning.
 * Agent steps wait for their board card; delivery steps receive source/result links. */

type AutomationRow = typeof automations.$inferSelect
type RunRow = typeof automationRuns.$inferSelect

const TICK_MS = 60_000
const RUNS_PAGE = 20
/** the number of runs kept per automation; older ones are pruned on write */
const RUNS_KEEP = 100

/* ------------------------------------------------------------------ */
/* Rows                                                                */

function toRun(row: RunRow): AutomationRun {
  return {
    id: row.id,
    automationId: row.automationId,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    status: row.status as AutomationRun['status'],
    summary: row.summary,
    error: row.error,
    canvasId: row.canvasId,
    failure: row.failure === 'reconnect' ? 'reconnect' : null,
  }
}

async function lastRuns(ids: string[]): Promise<Map<string, RunRow>> {
  const out = new Map<string, RunRow>()
  if (ids.length === 0) return out
  const rows = await db
    .select()
    .from(automationRuns)
    .where(inArray(automationRuns.automationId, ids))
    .orderBy(desc(automationRuns.startedAt))
  for (const r of rows) if (!out.has(r.automationId)) out.set(r.automationId, r)
  return out
}

function toAutomation(row: AutomationRow, last: RunRow | undefined): Automation {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    trigger: row.trigger,
    schedule: row.schedule,
    steps: row.steps,
    nextRunAt: row.nextRunAt,
    lastRun: last
      ? {
          id: last.id,
          startedAt: last.startedAt,
          status: last.status as AutomationRun['status'],
          summary: last.summary,
          failure: last.failure === 'reconnect' ? 'reconnect' : null,
        }
      : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function listAutomations(ownerId: string): Promise<Automation[]> {
  const rows = await db
    .select()
    .from(automations)
    .where(eq(automations.ownerId, ownerId))
    .orderBy(desc(automations.updatedAt))
  const last = await lastRuns(rows.map((r) => r.id))
  return rows.map((r) => toAutomation(r, last.get(r.id)))
}

async function getRow(ownerId: string, id: string): Promise<AutomationRow | undefined> {
  const [row] = await db
    .select()
    .from(automations)
    .where(and(eq(automations.id, id), eq(automations.ownerId, ownerId)))
  return row ?? undefined
}

async function getAutomation(ownerId: string, id: string): Promise<Automation | undefined> {
  const row = await getRow(ownerId, id)
  if (!row) return undefined
  const last = await lastRuns([row.id])
  return toAutomation(row, last.get(row.id))
}

/** When the scheduler should fire this row next — null while it can't run.
 *  For a watch trigger it is the next reading, not a run. */
function scheduleNext(
  row: Pick<AutomationRow, 'enabled' | 'schedule' | 'steps' | 'trigger'>,
  after = Date.now(),
): number | null {
  if (!row.enabled || row.trigger.type === 'approval' || incompleteReason(row.steps, row.trigger)) return null
  if (row.trigger.type === 'posthog') return after + POSTHOG_WATCH_INTERVAL_MS
  return nextRunAt(row.schedule, after)
}

function isWatch(trigger: AutomationRow['trigger']): trigger is WatchTrigger {
  return trigger.type !== 'schedule' && trigger.type !== 'approval'
}

/** One outstanding warning per watch. Its id cannot collide with a run's nanoid.
 * A failed reading didn't start a workflow, so it never consumes the watch window. */
function watchWarningId(id: string): string {
  return `watch:${id}`
}

/** Read a watch trigger once through the extension that owns it. */
async function readWatch(row: Pick<AutomationRow, 'ownerId' | 'trigger'>): Promise<AutomationWatchReading> {
  if (!isWatch(row.trigger)) throw new StepError('not a watch trigger')
  const extension = extensions.find((e) => e.id === row.trigger.type)
  if (!extension?.evaluateAutomationWatch) throw new StepError(`no integration handles a "${row.trigger.type}" trigger`)
  try {
    return await extension.evaluateAutomationWatch(row.trigger, { ownerId: row.ownerId })
  } catch (err) {
    if (err instanceof AutomationPullError) throw new StepError(err.message, err.failure ?? null)
    throw err
  }
}

/** Which of the canvases an automation names the owner durably reaches, read once (and before
 *  any transaction, which an access read must not wait inside). A canvas not named is not reached.
 *  The canvases it reaches are opened and held here too, for what reads them next, until the
 *  caller's `release`: never one it does not reach, and none when there are more than the
 *  automations named can hold (their steps and triggers), which `normalizeSteps` refuses before
 *  anything reads them. */
type Reach = (canvasId: string) => boolean

async function reachOf(
  ownerId: string,
  ...named: { steps?: unknown; trigger?: unknown }[]
): Promise<{ reaches: Reach; release: () => void }> {
  const held = await canvasesHeld(ownerId, namedCanvases(named))
  const release = held.size <= named.length * (MAX_STEPS + 1) ? await openHeld(held) : () => {}
  return { reaches: (canvasId) => held.has(canvasId), release }
}

/** Open the canvases and keep them in memory (metadata only) until the returned release: one
 *  opened first stays while the next opens, and through every await that reads them after. */
async function openHeld(canvasIds: Iterable<string>): Promise<() => void> {
  const releases: (() => void)[] = []
  const release = () => releases.forEach((one) => one())
  const opened = await Promise.allSettled(
    [...new Set(canvasIds)].map(async (canvasId) => {
      if (store.canvasIfLoaded(canvasId) ?? (await store.open(canvasId))) releases.push(store.hold(canvasId, NO_PAGES))
    }),
  )
  const failed = opened.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed) {
    release()
    throw failed.reason
  }
  return release
}

/** The canvases its steps and trigger name, read loosely: a request's input is not checked yet. */
function namedCanvases(parts: { steps?: unknown; trigger?: unknown }[]): string[] {
  const ids = new Set<string>()
  const add = (value: unknown) => {
    const canvasId: unknown = value && typeof value === 'object' && 'canvasId' in value ? value.canvasId : undefined
    if (typeof canvasId === 'string') ids.add(canvasId.trim())
  }
  for (const { steps, trigger } of parts) {
    if (Array.isArray(steps)) steps.forEach(add)
    add(trigger)
  }
  return [...ids]
}

/** Every step's canvas must be one the owner durably reaches — a share-link
 *  visit is not a place to park an automation that outlives the visit. */
function checkCanvases(reaches: Reach, steps: Step[]): string | undefined {
  for (const s of steps) if (s.canvasId && !reaches(s.canvasId)) return 'one of the canvases is not yours'
  return undefined
}

export interface AutomationInput {
  name?: unknown
  enabled?: unknown
  schedule?: unknown
  steps?: unknown
  trigger?: unknown
}

function parseInput(
  body: AutomationInput,
  reaches: Reach,
  current?: AutomationRow,
): Pick<AutomationRow, 'name' | 'enabled' | 'schedule' | 'steps' | 'trigger'> | string {
  const name =
    body.name === undefined ? (current?.name ?? 'Untitled automation') : String(body.name).trim().slice(0, MAX_NAME)
  if (!name) return 'name is required'
  const enabled = body.enabled === undefined ? (current?.enabled ?? true) : !!body.enabled
  const trigger =
    body.trigger === undefined ? (current?.trigger ?? { type: 'schedule' as const }) : normalizeTrigger(body.trigger)
  if (typeof trigger === 'string') return trigger
  if (trigger.type === 'approval' && trigger.canvasId && !reaches(trigger.canvasId))
    return 'the approval canvas is not yours'
  const schedule =
    body.schedule === undefined ? (current?.schedule ?? normalizeSchedule({})) : normalizeSchedule(body.schedule)
  let steps: Step[]
  if (body.steps === undefined) steps = current?.steps ?? []
  else {
    const parsed = normalizeSteps(body.steps)
    if (typeof parsed === 'string') return parsed
    /* a canvas the owner reaches is open (reachOf); one they do not fails checkCanvases below */
    steps = narrowStepRoles(parsed, (canvasId) => rosterFor(store.canvasIfLoaded(canvasId)))
  }
  const bad = checkCanvases(reaches, steps)
  if (bad) return bad
  if (trigger.type === 'approval' && steps.some((s) => s.canvasId && s.canvasId !== trigger.canvasId))
    return 'Approval workflow steps must use the watched canvas'
  return { name, enabled, schedule, steps, trigger }
}

export async function createAutomation(ownerId: string, body: AutomationInput): Promise<Automation | string> {
  const { reaches, release } = await reachOf(ownerId, body)
  let parsed: ReturnType<typeof parseInput>
  try {
    parsed = parseInput(body, reaches)
  } finally {
    release()
  }
  if (typeof parsed === 'string') return parsed
  const now = Date.now()
  const row: AutomationRow = {
    id: nanoid(8),
    ownerId,
    ...parsed,
    approvalSince: now,
    nextRunAt: scheduleNext(parsed, now),
    createdAt: now,
    updatedAt: now,
  }
  await db.insert(automations).values(row)
  return toAutomation(row, undefined)
}

export async function updateAutomation(
  ownerId: string,
  id: string,
  body: AutomationInput,
): Promise<Automation | string | undefined> {
  /* read, merge and write under a row lock: the next run is derived from
     the row as it is AFTER this request, never from a copy another request
     may already have changed */
  /* the canvases the row names, read before the lock: one it names only after a change made
     meanwhile is not reached, and the update is refused */
  const [stored] = await db
    .select({ steps: automations.steps, trigger: automations.trigger })
    .from(automations)
    .where(and(eq(automations.id, id), eq(automations.ownerId, ownerId)))
  const { reaches, release } = await reachOf(ownerId, body, stored ?? {})
  const out = await db
    .transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(automations)
        .where(and(eq(automations.id, id), eq(automations.ownerId, ownerId)))
        .for('update')
      if (!current) return undefined
      const parsed = parseInput(body, reaches, current)
      if (typeof parsed === 'string') return parsed
      const now = Date.now()
      /* write only what this request carries: a rename must not put another
       request's field back the way it was */
      // Even two edits in the same millisecond must invalidate a pending watch reading.
      const patch: Partial<AutomationRow> = {
        updatedAt: Math.max(now, current.updatedAt + 1),
        nextRunAt: scheduleNext(parsed, now),
      }
      if (body.name !== undefined) patch.name = parsed.name
      if (body.enabled !== undefined) patch.enabled = parsed.enabled
      if (body.schedule !== undefined) patch.schedule = parsed.schedule
      if (body.steps !== undefined) patch.steps = parsed.steps
      if (body.trigger !== undefined) patch.trigger = parsed.trigger
      const triggerChanged = JSON.stringify(current.trigger) !== JSON.stringify(parsed.trigger)
      if (isWatch(current.trigger) && (triggerChanged || !parsed.enabled))
        await tx.delete(automationRuns).where(eq(automationRuns.id, watchWarningId(id)))
      if (
        triggerChanged ||
        (!current.enabled && parsed.enabled) ||
        (incompleteReason(current.steps, current.trigger) && !incompleteReason(parsed.steps, parsed.trigger))
      )
        patch.approvalSince = now
      const [row] = await tx.update(automations).set(patch).where(eq(automations.id, id)).returning()
      return row
    })
    .finally(release)
  if (!out || typeof out === 'string') return out
  const last = await lastRuns([id])
  return toAutomation(out, last.get(id))
}

export async function deleteAutomation(ownerId: string, id: string): Promise<boolean> {
  const canceled = await db.transaction(async (tx) => {
    const gone = await tx
      .delete(automations)
      .where(and(eq(automations.id, id), eq(automations.ownerId, ownerId)))
      .returning({ id: automations.id })
    if (!gone.length) return undefined
    // This update serializes with queueAgent's task commit, so even a task
    // dispatched concurrently with deletion is included in cancellation.
    const active = await tx
      .update(automationRuns)
      .set({ status: 'failed', endedAt: Date.now() })
      .where(and(eq(automationRuns.automationId, id), eq(automationRuns.status, 'running')))
      .returning()
    await tx.delete(automationRuns).where(eq(automationRuns.automationId, id))
    await tx.delete(automationApprovals).where(eq(automationApprovals.automationId, id))
    return active
  })
  if (!canceled) return false
  for (const run of canceled) {
    const step = run.state?.steps[run.state.stepIndex]
    if (!step || !run.state?.taskId) continue
    await actions.failCard(step.canvasId, run.state.taskId, 'The automation was deleted')
  }
  return true
}

export async function listRuns(ownerId: string, id: string, before?: number): Promise<AutomationRun[] | undefined> {
  const row = await getRow(ownerId, id)
  if (!row) return undefined
  const rows = await db
    .select()
    .from(automationRuns)
    .where(
      before
        ? and(eq(automationRuns.automationId, id), lte(automationRuns.startedAt, before - 1))
        : eq(automationRuns.automationId, id),
    )
    .orderBy(desc(automationRuns.startedAt))
    .limit(RUNS_PAGE)
  return rows.map(toRun)
}

/* ------------------------------------------------------------------ */
/* Running                                                             */

const running = new Set<string>()

class StepError extends Error {
  failure: AutomationRun['failure']
  constructor(message: string, failure: AutomationRun['failure'] = null) {
    super(message)
    this.failure = failure
  }
}

/** A pull reads and writes its canvas's frames: loaded and held for the
 *  length of the pull (store.withCanvas). */
function runPull(
  row: AutomationRow,
  step: Extract<Step, { type: 'pull' }>,
  actorName: string,
): Promise<{ summary: string; brief?: string; url?: string }> {
  return store.withCanvas(step.canvasId, () => pullInto(row, step, actorName))
}

async function pullInto(
  row: AutomationRow,
  step: Extract<Step, { type: 'pull' }>,
  actorName: string,
): Promise<{ summary: string; brief?: string; url?: string }> {
  if (step.provider !== 'meta') {
    const extension = extensions.find((e) => e.id === step.provider)
    if (!extension?.runAutomationPull) throw new StepError(`no integration handles a "${step.provider}" pull`)
    try {
      const result = await extension.runAutomationPull(step, {
        ownerId: row.ownerId,
        actor: actions.resolveActor({ name: actorName, kind: 'user' }),
      })
      return typeof result === 'string' ? { summary: result } : result
    } catch (err) {
      if (err instanceof AutomationPullError) throw new StepError(err.message, err.failure ?? null)
      throw err
    }
  }
  const connection = await meta.getConnection(row.ownerId)
  if (!connection) throw new StepError('Meta is not connected', 'reconnect')
  try {
    const result = await meta.pullCreatives({
      connection,
      accountId: step.accountId,
      filter: step.filter,
      canvasId: step.canvasId,
      ownerId: row.ownerId,
      actor: actions.resolveActor({ name: actorName, kind: 'user' }),
    })
    const n = result.created.length
    const noun = n === 1 ? 'creative' : 'creatives'
    const summary = result.skipped > 0 ? `${n} new ${noun} (${result.skipped} already here)` : `${n} ${noun} pulled`
    return { summary: result.failed ? `${summary} · ${result.failed} failed` : summary }
  } catch (err) {
    if (err instanceof meta.MetaAuthError)
      throw new StepError(`Meta rejected the connection: ${err.message}`, 'reconnect')
    throw err
  }
}

const canvasUrl = (id: string) => `${env.BETTER_AUTH_URL}/c/${encodeURIComponent(id)}`
const frameUrl = (canvasId: string, id: string) => `${canvasUrl(canvasId)}?frame=${encodeURIComponent(id)}`

function sourceIsCurrent(source: ApprovedSource): boolean {
  const frame = store.getFrame(source.id)
  return (
    frame?.canvasId === source.canvasId &&
    !!frame.approval &&
    !isReopened(frame.approval) &&
    frame.approval.approvedAt === source.approval.approvedAt &&
    frame.approval.approvedFrameUpdatedAt === source.approval.approvedFrameUpdatedAt
  )
}

/** The status a source entered, as its canvas names it now. */
function statusName(source: ApprovedSource): string {
  return frameStatusOf(source.approval, actions.frameStatusesFor(source.canvasId)).name
}

function runContext(state: AutomationRunState, canvasId: string): string {
  return [
    state.sources.length ? 'Approved designs:' : 'Design canvas:',
    ...state.sources.map(
      (s) =>
        `${s.name.slice(0, 100)} — ${statusName(s).slice(0, 60)}, set by ${s.approval.approvedBy.slice(0, 100)}\n${frameUrl(s.canvasId, s.id)}`,
    ),
    canvasUrl(canvasId),
    ...(state.links.length ? ['Workflow results:', ...state.links] : []),
  ].join('\n')
}

/** Commit the task and the run's wait point together, before waking the agent. */
async function queueAgent(
  row: AutomationRow,
  run: RunRow,
  state: AutomationRunState,
  step: Extract<Step, { type: 'agent' }>,
) {
  const gate = await allowance.consumeResidentTask(row.ownerId)
  if (!gate.ok) throw new StepError('no model account connected — the Doop Agent has nothing to run on')
  let committed = false
  try {
    const sourceBrief = state.sources.length
      ? [
          'Approved original source frames (IDs):',
          ...state.sources.map((s) => `${s.id} (approved revision ${s.approval.approvedFrameUpdatedAt})`),
          'Read each original with inspect_frame and get_frame_html first. If its status has changed since (or its design changed and it went back to review), stop. Keep the originals untouched. Create new draft frames; do not approve generated designs or change any frame status.',
          '',
        ].join('\n')
      : ''
    const earlierResults =
      state.summaries.length || state.links.length || state.briefs?.length
        ? [
            'Earlier steps in this workflow:',
            ...state.summaries,
            ...state.links,
            ...(state.briefs ?? []).map((brief) => `\n${brief}`),
            'Frame links above identify drafts produced or edited by earlier steps. Use these as inputs when the brief asks to extend, resize or localize earlier results. They are drafts and do not need approval to continue this workflow; only the original sources must remain approved.',
            '',
          ].join('\n')
        : ''
    /* a custom agent deleted since the step was saved hands it to the default */
    const pipeline = normalizePipeline(step.roles, rosterFor(store.getCanvas(step.canvasId))).slice(0, 1)
    const card: AgentTask = {
      id: nanoid(8),
      agentName: '',
      color: '#0177d3',
      status: `${sourceBrief}${earlierResults}${step.prompt}`,
      startedAt: Date.now(),
      queuedBy: automationQueuedBy(row.name),
      queuedByUserId: row.ownerId,
      pipeline,
      stage: 0,
    }
    state.taskId = card.id
    state.dispatching = false
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(automationRuns)
        .set({ state, summary: `Working on ${step.title || 'agent task'}` })
        .where(
          and(
            eq(automationRuns.id, run.id),
            eq(automationRuns.status, 'running'),
            eq(automationRuns.leaseUntil, run.leaseUntil),
          ),
        )
        .returning({ id: automationRuns.id })
      if (!updated.length) throw new StepError('The automation was stopped')
      await tx.insert(tasks).values({
        id: card.id,
        canvasId: step.canvasId,
        agentName: card.agentName,
        color: card.color,
        status: card.status,
        startedAt: card.startedAt,
        queuedBy: card.queuedBy,
        queuedByUserId: row.ownerId,
        pipeline: pipeline.join(','),
        stage: 0,
      })
    })
    committed = true
    await actions.publishQueuedCard(step.canvasId, card)
    const { onFeedback } = await import('../agents/resident.ts')
    onFeedback(step.canvasId)
  } finally {
    if (!committed) await allowance.refundResidentTask(gate, row.ownerId)
  }
}

/** Advance one durable step. Leases serialize workers; interrupted external calls
 * fail visibly instead of replaying a possibly successful message or ticket. */
export async function advanceRun(id: string): Promise<void> {
  if (running.has(id)) return
  running.add(id)
  let run: RunRow | undefined
  /* the canvases the step reads stay in memory until it is done */
  let release: (() => void) | undefined
  try {
    ;[run] = await db
      .update(automationRuns)
      .set({ leaseUntil: Date.now() + 300_000 })
      .where(
        and(
          eq(automationRuns.id, id),
          eq(automationRuns.status, 'running'),
          lte(automationRuns.leaseUntil, Date.now()),
        ),
      )
      .returning()
    if (!run?.state) return
    const state = run.state
    const save = async (patch: Partial<RunRow>) => {
      const updated = await db
        .update(automationRuns)
        .set(patch)
        .where(
          and(
            eq(automationRuns.id, id),
            eq(automationRuns.status, 'running'),
            eq(automationRuns.leaseUntil, run!.leaseUntil),
          ),
        )
        .returning({ id: automationRuns.id })
      return updated.length > 0
    }
    try {
      const [row] = await db.select().from(automations).where(eq(automations.id, run.automationId))
      if (!row || !row.enabled) throw new StepError('The automation was turned off or deleted')
      if (await isBanned(row.ownerId)) throw new StepError('The automation owner’s account is suspended')
      const incomplete = incompleteReason(state.steps)
      if (incomplete) throw new StepError(incomplete)
      const reach = await reachOf(row.ownerId, { steps: state.steps })
      release = reach.release
      const bad = checkCanvases(reach.reaches, state.steps)
      if (bad) throw new StepError(bad)
      // Approval workflows use one canvas. Never open another canvas solely on the strength of a saved source.
      if (state.sources.some((source) => !reach.reaches(source.canvasId)))
        throw new StepError('the approval canvas is not yours')
      if (!state.sources.every(sourceIsCurrent))
        throw new StepError('An approved source changed or returned to draft. Review and approve it again.')
      if (state.dispatching)
        throw new StepError(
          'This step was interrupted. Check its destination before starting a new run; it may already have completed.',
        )
      const step = state.steps[state.stepIndex]
      if (!step) {
        await save({ status: 'ok', endedAt: Date.now(), summary: state.summaries.join(' · '), leaseUntil: 0 })
        return
      }
      if (state.taskId) {
        const [task] = await db.select().from(tasks).where(eq(tasks.id, state.taskId))
        if (!task) throw new StepError('The workflow task was removed')
        if (task.failedAt) throw new StepError(task.failureReason || 'The design task failed')
        if (!task.endedAt) {
          if (Date.now() - task.startedAt > 60 * 60_000) throw new StepError('The design task timed out after one hour')
          return
        }
        state.summaries.push(
          `Completed ${step.type === 'agent' ? step.title || roleName(step.roles[0], rosterFor(store.getCanvas(step.canvasId))) : 'design task'}`,
        )
        for (const frameId of (task.frameIds ?? '').split(',').filter(Boolean)) {
          if (store.getFrame(frameId)?.canvasId === step.canvasId && state.links.length < 30)
            state.links.push(frameUrl(step.canvasId, frameId))
        }
        delete state.taskId
      } else {
        state.dispatching = true
        if (!(await save({ state }))) throw new StepError('The automation was stopped before dispatch')
        if (step.type === 'agent') {
          await queueAgent(row, run, state, step)
          return
        }
        if (step.type === 'pull') {
          const pulled = await runPull(row, step, `${(await getUserName(row.ownerId)) ?? 'Automation'} · ${row.name}`)
          state.summaries.push(pulled.summary)
          if (pulled.brief) (state.briefs ??= []).push(pulled.brief)
          if (pulled.url && state.links.length < 30) state.links.push(pulled.url)
        } else {
          const extension = extensions.find((e) => e.id === step.type)
          if (!extension?.runAutomationAction) throw new StepError(`No integration handles ${step.type}`)
          const result = await extension.runAutomationAction(step, {
            ownerId: row.ownerId,
            context: runContext(state, step.canvasId),
          })
          state.summaries.push(result.summary)
          if (result.url) state.links.push(result.url)
        }
        state.dispatching = false
      }
      state.stepIndex++
      const done = state.stepIndex >= state.steps.length
      await save({
        state,
        summary: state.summaries.join(' · '),
        status: done ? 'ok' : 'running',
        endedAt: done ? Date.now() : null,
      })
      if (done) await pruneRuns(row.id)
    } catch (error) {
      const step = state.steps[state.stepIndex]
      try {
        if (state.taskId && step) await actions.failCard(step.canvasId, state.taskId, 'The automation stopped')
      } finally {
        await save({
          status: 'failed',
          endedAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
          failure: error instanceof StepError || error instanceof AutomationPullError ? (error.failure ?? null) : null,
        })
      }
      await pruneRuns(run.automationId)
    }
  } finally {
    release?.()
    if (run)
      await db
        .update(automationRuns)
        .set({ leaseUntil: 0 })
        .where(and(eq(automationRuns.id, id), eq(automationRuns.leaseUntil, run.leaseUntil)))
    running.delete(id)
  }
}

/** Approval runs claim durable receipts under the automation lock. Scheduled and
 * manual runs share the same execution path and wait for agent results. */
export async function runAutomation(
  id: string,
  opts: {
    scheduled?: boolean
    approved?: boolean
    watched?: AutomationWatchReading & { updatedAt: number }
    /** a watch's own run: refused when any run started within this window */
    windowMs?: number
  } = {},
): Promise<AutomationRun | undefined> {
  /* the owner's reach on the canvas it watches is read first: an automation's owner never
     changes, and a canvas it watches only after a change made meanwhile is not reached */
  const [owner] = await db
    .select({ ownerId: automations.ownerId, trigger: automations.trigger })
    .from(automations)
    .where(eq(automations.id, id))
  if (!owner) return undefined
  const { reaches, release } = await reachOf(owner.ownerId, owner)
  const run = await db
    .transaction(async (tx) => {
      const [row] = await tx.select().from(automations).where(eq(automations.id, id)).for('update')
      if (!row || !row.enabled) return undefined
      if (opts.watched && (!isWatch(row.trigger) || opts.watched.updatedAt !== row.updatedAt)) return undefined
      if (opts.windowMs) {
        /* under the row lock, so a run by hand that finished while the reading
         was in flight still counts as this window's one */
        const [latest] = await tx
          .select({ startedAt: automationRuns.startedAt })
          .from(automationRuns)
          .where(and(eq(automationRuns.automationId, id), ne(automationRuns.id, watchWarningId(id))))
          .orderBy(desc(automationRuns.startedAt))
          .limit(1)
        if (latest && Date.now() - latest.startedAt < opts.windowMs) return undefined
      }
      const active = await tx
        .select({ id: automationRuns.id })
        .from(automationRuns)
        .where(and(eq(automationRuns.automationId, id), eq(automationRuns.status, 'running')))
        .limit(1)
      if (active.length) return undefined
      if (opts.scheduled && row.trigger.type !== 'schedule') return undefined
      const sources: ApprovedSource[] = []
      if (row.trigger.type === 'approval') {
        if (incompleteReason(row.steps, row.trigger)) return undefined
        /* only a canvas the owner reaches was opened (reachOf) */
        const canvas = reaches(row.trigger.canvasId) ? store.getCanvas(row.trigger.canvasId) : undefined
        if (!canvas) return undefined
        const receipts = await tx
          .select({ frameId: automationApprovals.frameId, approvedAt: automationApprovals.approvedAt })
          .from(automationApprovals)
          .where(eq(automationApprovals.automationId, id))
        const handled = new Set(receipts.map((receipt) => `${receipt.frameId}:${receipt.approvedAt}`))
        const statuses = actions.frameStatusesFor(canvas.id)
        for (const frame of canvas.frames) {
          if (
            !frame.approval ||
            !triggerMatchesStatus(row.trigger, frame.approval, statuses) ||
            (opts.approved && frame.approval.approvedAt < row.approvalSince)
          )
            continue
          if (handled.has(`${frame.id}:${frame.approval.approvedAt}`)) continue
          const source: ApprovedSource = {
            id: frame.id,
            canvasId: frame.canvasId,
            name: frame.name,
            approval: { ...frame.approval },
          }
          const inserted = await tx
            .insert(automationApprovals)
            .values({ automationId: id, frameId: source.id, approvedAt: source.approval.approvedAt })
            .onConflictDoNothing()
            .returning()
          if (inserted.length) sources.push(source)
          if (sources.length >= 10) break
        }
        if (!sources.length) return undefined
      } else if (opts.approved) return undefined
      const state: AutomationRunState = {
        steps: row.steps,
        sources,
        stepIndex: 0,
        summaries: opts.watched ? [opts.watched.summary] : [],
        links: [],
        ...(opts.watched?.brief ? { briefs: [opts.watched.brief] } : {}),
      }
      if (opts.watched) await tx.delete(automationRuns).where(eq(automationRuns.id, watchWarningId(id)))
      const [created] = await tx
        .insert(automationRuns)
        .values({
          id: nanoid(8),
          automationId: id,
          startedAt: Date.now(),
          status: 'running',
          canvasId: row.steps[0]?.canvasId ?? null,
          state,
        })
        .returning()
      return created
    })
    .finally(release)
  if (!run) return undefined
  /* a job of its own, also when a person's request started it */
  await detached(() => advanceRun(run.id))
  const [updated] = await db.select().from(automationRuns).where(eq(automationRuns.id, run.id))
  return updated ? toRun(updated) : undefined
}

const WORKFLOW_CONCURRENCY = 4
const workflowJobs = new Map<string, Promise<void>>()
const workflowQueue: { id: string; run: () => Promise<void>; done: () => void }[] = []
let activeWorkflowJobs = 0

/** A process-wide bounded queue, with one job per automation. Discovery can run
 * again while an integration is awaiting I/O; fast workflows keep progressing. */
function pumpWorkflows(): void {
  while (activeWorkflowJobs < WORKFLOW_CONCURRENCY && workflowQueue.length) {
    const job = workflowQueue.shift()!
    activeWorkflowJobs++
    void job
      .run()
      .catch((error) => console.error('[automations] workflow job failed', job.id, error))
      .finally(() => {
        activeWorkflowJobs--
        workflowJobs.delete(job.id)
        job.done()
        pumpWorkflows()
      })
  }
}

function enqueueWorkflow(id: string): Promise<void> {
  const existing = workflowJobs.get(id)
  if (existing) return existing
  let done!: () => void
  const completion = new Promise<void>((resolve) => {
    done = resolve
  })
  workflowJobs.set(id, completion)
  workflowQueue.push({
    id,
    done,
    run: async () => {
      const active = await db
        .select({ id: automationRuns.id })
        .from(automationRuns)
        .where(and(eq(automationRuns.automationId, id), eq(automationRuns.status, 'running')))
      for (const run of active) await advanceRun(run.id)
      await runAutomation(id, { approved: true })
    },
  })
  pumpWorkflows()
  return completion
}

export async function tickWorkflows(): Promise<void> {
  const [active, enabled] = await Promise.all([
    db.select({ id: automationRuns.automationId }).from(automationRuns).where(eq(automationRuns.status, 'running')),
    db
      .select({ id: automations.id, trigger: automations.trigger })
      .from(automations)
      .where(eq(automations.enabled, true)),
  ])
  const ids = new Set([
    ...active.map((run) => run.id),
    ...enabled.filter((row) => row.trigger.type === 'approval').map((row) => row.id),
  ])
  await Promise.all([...ids].map(enqueueWorkflow))
}

async function pruneRuns(automationId: string): Promise<void> {
  const rows = await db
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .where(and(eq(automationRuns.automationId, automationId), ne(automationRuns.status, 'running')))
    .orderBy(desc(automationRuns.startedAt))
    .offset(RUNS_KEEP)
  if (rows.length > 0)
    await db.delete(automationRuns).where(
      inArray(
        automationRuns.id,
        rows.map((r) => r.id),
      ),
    )
}

/* ------------------------------------------------------------------ */
/* Scheduler                                                           */

/** Fire every automation whose time has come. The claim is one conditional
 *  update — move `next_run_at` forward only if it still holds the value we
 *  read — so with several server replicas on one database exactly one of
 *  them runs each occurrence, and a crash mid-run costs that occurrence
 *  rather than leaving a stuck row. */
export async function tick(now = Date.now()): Promise<number> {
  const due = await db
    .select()
    .from(automations)
    .where(and(eq(automations.enabled, true), isNotNull(automations.nextRunAt), lte(automations.nextRunAt, now)))
  let fired = 0
  for (const row of due) {
    if (row.nextRunAt === null) continue
    const claimed = await db
      .update(automations)
      .set({ nextRunAt: scheduleNext(row, now) })
      .where(and(eq(automations.id, row.id), eq(automations.nextRunAt, row.nextRunAt)))
      .returning({ id: automations.id })
    if (claimed.length === 0) continue
    fired++
    if (isWatch(row.trigger)) {
      checkWatch(row, now).catch((err) => console.error('[automations] watch failed', row.id, err))
      continue
    }
    runAutomation(row.id, { scheduled: true }).catch((err) => console.error('[automations] run failed', row.id, err))
  }
  return fired
}

/** One reading of a watch trigger. A reading above the line starts a run,
 *  at most once per window: a page that stays bad for a week gets one
 *  redesign, not one every quarter hour. The latest run, whoever started
 *  it, is the record of that: checked here before PostHog is asked, and
 *  again under the automation's lock when the run is created. A rejected
 *  connection stays visible until a reading succeeds. */
async function checkWatch(row: AutomationRow, now: number): Promise<void> {
  if (!isWatch(row.trigger) || (await isBanned(row.ownerId))) return
  const windowMs = row.trigger.days * 86_400_000
  const last = (await lastRuns([row.id])).get(row.id)
  const warningId = watchWarningId(row.id)
  if (last && last.id !== warningId && now - last.startedAt < windowMs) return
  let reading: AutomationWatchReading | undefined
  try {
    reading = await readWatch(row)
  } catch (error) {
    if (!(error instanceof StepError && error.failure === 'reconnect')) throw error
  }
  if (reading?.fired) {
    await runAutomation(row.id, { watched: { ...reading, updatedAt: row.updatedAt }, windowMs })
    return
  }
  if (reading && last?.id !== warningId) return
  if (await isBanned(row.ownerId)) return
  await db.transaction(async (tx) => {
    // Ignore a late response after an edit, deletion, newer poll or manual run.
    const [current] = await tx.select().from(automations).where(eq(automations.id, row.id)).for('update')
    if (
      !current?.enabled ||
      current.ownerId !== row.ownerId ||
      current.updatedAt !== row.updatedAt ||
      current.nextRunAt !== scheduleNext(row, now)
    )
      return
    if (reading) {
      await tx.delete(automationRuns).where(eq(automationRuns.id, warningId))
      return
    }
    const [latest] = await tx
      .select({ id: automationRuns.id })
      .from(automationRuns)
      .where(eq(automationRuns.automationId, row.id))
      .orderBy(desc(automationRuns.startedAt))
      .limit(1)
    if (latest?.id !== last?.id) return
    const times = { startedAt: now, endedAt: Math.max(now, Date.now()) }
    await tx
      .insert(automationRuns)
      .values({
        id: warningId,
        automationId: row.id,
        ...times,
        status: 'failed',
        failure: 'reconnect',
        error: 'Reconnect PostHog to resume page readings.',
      })
      .onConflictDoUpdate({ target: automationRuns.id, set: times })
  })
}

let timer: NodeJS.Timeout | undefined

export function startScheduler(): void {
  if (timer) return
  timer = setInterval(() => {
    tick().catch((err) => console.error('[automations] tick failed', err))
  }, TICK_MS)
  timer.unref()
  void tickWorkflows().catch((err) => console.error('[automations] workflow tick failed', err))
  const workTimer = setInterval(() => {
    void tickWorkflows().catch((err) => console.error('[automations] workflow tick failed', err))
  }, 5_000)
  workTimer.unref()
}

/* ------------------------------------------------------------------ */
/* REST                                                                */

export const automationsRouter = express.Router()

automationsRouter.get('/', async (req, res) => {
  res.json(await listAutomations(req.user!.id))
})

automationsRouter.post('/', async (req, res) => {
  const out = await createAutomation(req.user!.id, req.body ?? {})
  if (typeof out === 'string') return res.status(400).json({ error: out })
  res.json(out)
})

automationsRouter.get('/:id', async (req, res) => {
  const out = await getAutomation(req.user!.id, req.params.id)
  if (!out) return res.status(404).json({ error: 'not found' })
  res.json(out)
})

automationsRouter.patch('/:id', async (req, res) => {
  const out = await updateAutomation(req.user!.id, req.params.id, req.body ?? {})
  if (!out) return res.status(404).json({ error: 'not found' })
  if (typeof out === 'string') return res.status(400).json({ error: out })
  res.json(out)
})

automationsRouter.delete('/:id', async (req, res) => {
  if (!(await deleteAutomation(req.user!.id, req.params.id))) return res.status(404).json({ error: 'not found' })
  res.json({ ok: true })
})

automationsRouter.get('/:id/runs', async (req, res) => {
  const before = Number(req.query.before) || undefined
  const out = await listRuns(req.user!.id, req.params.id, before)
  if (!out) return res.status(404).json({ error: 'not found' })
  res.json(out)
})

/* Run now starts unprocessed approvals or a scheduled workflow. Long-running
   tasks continue in the worker; the response is the current run state. */
automationsRouter.post('/:id/run', async (req, res) => {
  const row = await getRow(req.user!.id, req.params.id)
  if (!row) return res.status(404).json({ error: 'not found' })
  if (!row.enabled) return res.status(400).json({ error: 'Turn the automation on before running it' })
  let watched: AutomationWatchReading | undefined
  if (isWatch(row.trigger)) {
    if (incompleteReason(row.steps, row.trigger)) return res.status(400).json({ error: 'Finish the setup first' })
    try {
      watched = await readWatch(row)
    } catch (error) {
      if (error instanceof StepError) return res.status(400).json({ error: error.message, failure: error.failure })
      throw error
    }
  }
  const run = await runAutomation(row.id, { watched: watched && { ...watched, updatedAt: row.updatedAt } })
  if (!run)
    return res.status(409).json({
      error: watched
        ? 'This automation changed or is already running. Refresh and try again.'
        : 'Already running, or no unprocessed approved designs. New approvals run automatically.',
    })
  res.json(run)
})
