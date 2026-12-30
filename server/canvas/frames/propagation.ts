import { pendingPropertyCommit, PropertyCommitPending } from './propertyCommit.ts'
import type { Actor } from '../../../shared/types.ts'
import { untilStored } from '../../db/writes/lifecycle.ts'
import { FrameHtmlNotLoadedError, htmlLoaded, mentionsAny, rendersOnRead } from './frameHtml.ts'
import { TURN_TIMEOUT_MS } from './frameThread.ts'
import { store } from '../store.ts'
import { detached } from '../../db/writes/journal.ts'
import { runOperation, WorkBudgetError } from '../workBudget.ts'

/**
 * A synchronous sweep can block the event loop. Interleave canvases one frame at a time and coalesce repeated
 * requests. Propagation only needs loaded frames because stored references expand on read. Detachment holds its
 * targets in memory until they have all had a turn.
 */

export type FrameTask = 'detach' | 'propagate'

/* a frame both tasks wait on is detached first, so the propagation sees the result */
const TASK_ORDER: readonly FrameTask[] = ['detach', 'propagate']

interface TouchedFrame {
  id: string
  name: string
  approvalLost: boolean
}

export interface FrameOutcome {
  /** the frame shows the change now: rendered again in memory, or rewritten where what it
   *  stores changed too */
  touched?: TouchedFrame
  /** something else wrote the frame while it was being prepared: nothing was written, try again */
  requeue?: boolean
  /** the frame cannot be worked on for now (an agent is streaming into it): the request is
   *  kept, outside the queue, until `resumeFrame` says the frame is free again */
  defer?: boolean
  /** what the task counts (instances detached) */
  count?: number
}

export interface DrainReport {
  /** ids of the components the work was for, in the order they were asked for */
  components: string[]
  frames: TouchedFrame[]
  count: number
}

export interface FrameTaskHandler {
  /** The frames the task visits on this canvas: every one (the canvas is loaded and held
   *  for it), or the ones in memory when it is asked for. Every one, when absent. */
  scope?(canvasId: string): 'all' | 'loaded'
  /** Do the task on one frame: the read and the write share a step. */
  frame: FrameRunner
  /** The canvas has no frame left waiting for this task. */
  drained(canvasId: string, report: DrainReport, actor: Actor): void
}

interface TaskState {
  /** frames still to visit, each with the components asking for it */
  todo: Map<string, Set<string>>
  inFlight?: Set<string>
  attempts: Map<string, number>
  components: Set<string>
  touched: Map<string, TouchedFrame>
  count: number
  actor: Actor
}

interface Job {
  canvasId: string
  tasks: Map<FrameTask, TaskState>
  /** lets the canvas go again, once a task that works on all of it has taken hold of it */
  release?: () => void
  needsAll?: boolean
  /** set while frame HTML the job needs is being read: it takes no turn until then */
  loading: boolean
  waiters: ((reports: DrainReports) => void)[]
  /** what tasks that have already drained reported, for whoever waits on the canvas */
  reports: DrainReports
  /** a turn of this canvas is in flight: its next waits for it, other canvases do not */
  busy: boolean
}

export type DrainReports = Partial<Record<FrameTask, DrainReport>>

export interface FrameTurn {
  signal: AbortSignal
  /** Stop the turn timer while queued. Call the returned function at dispatch. */
  pauseForWorker?: () => () => void
}

/** One frame's turn of a task: its outcome, now or once the write that does it answers. */
export type FrameRunner = (
  canvasId: string,
  frameId: string,
  componentIds: string[],
  actor: Actor,
  turn?: FrameTurn,
) => FrameOutcome | Promise<FrameOutcome>

/** A frame changed under its preparation this many times in a row: left for its own next write. */
const MAX_ATTEMPTS = 5

/** How long a turn may go unanswered before it is said as failed for its frame and its canvas
 *  goes on. The worker is stopped too, so a late result cannot land. */
export { TURN_TIMEOUT_MS }
let turnTimeoutMs = TURN_TIMEOUT_MS

/** For tests: how long a turn may go unanswered; returns the setting it replaced. */
export function setTurnTimeout(ms: number): number {
  const was = turnTimeoutMs
  turnTimeoutMs = ms
  return was
}

const handlers = new Map<FrameTask, FrameTaskHandler>()
/** who does a frame's turn of a task in place of its handler: the canvas write entry */
const routes = new Map<FrameTask, FrameRunner>()
const jobs = new Map<string, Job>()

/** Defer work while a stream owns the frame. */
interface Deferred {
  canvasId: string
  tasks: Map<FrameTask, { componentIds: Set<string>; actor: Actor }>
}
const deferred = new Map<string, Deferred>()
/** the canvases taking turns, next first */
const ring: string[] = []
let scheduled = false
let idleWaiters: (() => void)[] = []

export function registerFrameTask(task: FrameTask, handler: FrameTaskHandler) {
  handlers.set(task, handler)
}

/** Send each frame's turn of `task` through `run` (the canvas write entry) instead of the
 *  handler's own `frame`; which frames, and what is said when they are done, stay the handler's. */
export function routeFrameTask(task: FrameTask, run: FrameRunner): FrameRunner | undefined {
  const was = routes.get(task)
  routes.set(task, run)
  return was
}

function jobFor(canvasId: string): Job {
  const existing = jobs.get(canvasId)
  if (existing) return existing
  const job: Job = { canvasId, tasks: new Map(), loading: false, waiters: [], reports: {}, busy: false }
  jobs.set(canvasId, job)
  ring.push(canvasId)
  return job
}

/** May the job take its turn? Not while a read it waits on is in flight, and a job that
 *  works on the whole canvas never reads a frame of one that is not loaded. */
function ready(job: Job): boolean {
  if (job.loading) return false
  if (!job.needsAll || store.isLoaded(job.canvasId)) return true
  /* a canvas that could not be read has nothing a job may touch */
  read(job, () => store.load(job.canvasId), true)
  return false
}

function read(job: Job, load: () => Promise<unknown>, whole: boolean) {
  job.loading = true
  load()
    .catch((error: unknown) => console.error('[propagation] reading frames failed', job.canvasId, error))
    .finally(() => {
      job.loading = false
      if (whole && !store.isLoaded(job.canvasId)) finish(job)
      schedule()
    })
}

/** The triggering write already updated exceptFrameId. */
export function enqueue(
  task: FrameTask,
  canvasId: string,
  componentIds: string[],
  actor: Actor,
  options: { exceptFrameId?: string; onlyFrameIds?: readonly string[] } = {},
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !componentIds.length) return
  const whole = (handlers.get(task)?.scope?.(canvasId) ?? 'all') === 'all'
  const job = jobFor(canvasId)
  const selected = options.onlyFrameIds && new Set(options.onlyFrameIds)
  if (whole) {
    job.release ??= store.hold(canvasId)
    if (!selected || canvas.frames.some((frame) => selected.has(frame.id) && !htmlLoaded(frame))) job.needsAll = true
  }
  let state = job.tasks.get(task)
  if (!state) {
    state = { todo: new Map(), attempts: new Map(), components: new Set(), touched: new Map(), count: 0, actor }
    job.tasks.set(task, state)
  }
  state.actor = actor
  for (const id of componentIds) state.components.add(id)
  for (const frame of canvas.frames) {
    if (frame.id === options.exceptFrameId) continue
    if (selected && !selected.has(frame.id)) continue
    /* not in memory: it is rendered from its components as they are when its page is read */
    if (!whole && !htmlLoaded(frame)) continue
    if (task === 'propagate' && !whole && rendersOnRead(frame) && !mentionsAny(frame, componentIds)) continue
    const waiting = state.todo.get(frame.id)
    if (waiting) for (const id of componentIds) waiting.add(id)
    else state.todo.set(frame.id, new Set(componentIds))
  }
  schedule()
}

function schedule() {
  if (scheduled || !ring.length) return
  scheduled = true
  /* A scheduled turn must not inherit the requesting operation's transaction. */
  setImmediate(() => detached(tick))
}

/** One tick: the next canvas that can work starts a turn, one frame. A canvas whose turn is
 *  still in flight is passed over; its turn schedules the next tick when it ends. */
function tick() {
  scheduled = false
  /* canvases still being read are passed over; when none can work, their load reschedules */
  for (const canvasId of [...ring]) {
    const job = jobs.get(canvasId)
    if (!job || job.busy) continue
    ring.splice(ring.indexOf(canvasId), 1)
    ring.push(canvasId)
    if (!store.canvasIfLoaded(canvasId)) {
      finish(job)
      continue
    }
    if (!ready(job)) continue
    job.busy = true
    step(job)
      .catch((error: unknown) => console.error('[propagation] a turn of the queue failed', canvasId, error))
      .finally(() => {
        job.busy = false
        schedule()
      })
    /* another canvas may start its turn on the next tick, whether or not this one has answered */
    schedule()
    return
  }
}

/** Discard late results after job replacement or canvas deletion. */
function gone(job: Job): boolean {
  if (jobs.get(job.canvasId) !== job) return true
  if (store.canvasIfLoaded(job.canvasId)) return false
  finish(job)
  return true
}

function nextWork(job: Job): { task: FrameTask; state: TaskState } | undefined {
  for (const task of TASK_ORDER) {
    const state = job.tasks.get(task)
    if (state) return { task, state }
  }
  return undefined
}

async function step(job: Job) {
  const work = nextWork(job)
  if (!work) return finish(job)
  const { task, state } = work
  const [frameId, componentIds] = state.todo.entries().next().value ?? []
  if (frameId && componentIds) {
    state.todo.delete(frameId)
    state.inFlight = componentIds
    try {
      await visit(job, task, state, frameId, [...componentIds])
    } finally {
      state.inFlight = undefined
    }
    /* nothing of the answer is kept for a canvas or a job that is no more: no report, no line */
    if (gone(job)) return
  }
  if (state.todo.size) return
  job.tasks.delete(task)
  const report: DrainReport = {
    components: [...state.components],
    frames: [...state.touched.values()],
    count: state.count,
  }
  job.reports[task] = merged(job.reports[task], report)
  guarded(`${task} drained`, job.canvasId, () => handlers.get(task)?.drained(job.canvasId, report, state.actor))
  if (!job.tasks.size) finish(job)
}

async function visit(job: Job, task: FrameTask, state: TaskState, frameId: string, componentIds: string[]) {
  /* its own operation: one frame's worth of budget, a name the stall watchdog can report,
     and one write boundary, so a frame is brought up to date whole or left as it was */
  let unread = false
  const run = routes.get(task) ?? handlers.get(task)?.frame
  const outcome = await guardedLater(`${task} of frame ${frameId}`, job.canvasId, async () => {
    try {
      return await untilStored(() =>
        answered((turn) =>
          runOperation(`queue ${task} frame ${frameId}`, job.canvasId, async () =>
            run?.(job.canvasId, frameId, componentIds, state.actor, turn),
          ),
        ),
      )
    } catch (error) {
      // A worker may have started before the final property commit guard.
      // Its transaction was rolled back. Wait, then prepare from current inputs.
      if (error instanceof PropertyCommitPending) {
        await pendingPropertyCommit(job.canvasId)
        return { requeue: true }
      }
      if (!(error instanceof FrameHtmlNotLoadedError)) throw error
      unread = true
      return undefined
    }
  })
  if (gone(job)) return
  /* the frame's write reads a frame that is not in memory (a main it holds a copy of): read
     what a write to it may read, then its turn comes again */
  if (unread) {
    if (!again(state, frameId, componentIds)) return
    return read(job, () => store.loadForFrames(job.canvasId, [frameId]), false)
  }
  if (!outcome) return
  if (outcome.defer) return defer(job.canvasId, task, frameId, componentIds, state.actor)
  if (outcome.count) state.count += outcome.count
  if (outcome.touched) {
    const before = state.touched.get(frameId)
    state.touched.set(frameId, {
      ...outcome.touched,
      approvalLost: outcome.touched.approvalLost || !!before?.approvalLost,
    })
  }
  /* a frame left out of a propagation catches up when it is next written or read; nothing makes up for a detach */
  const tries = task === 'detach' ? Infinity : MAX_ATTEMPTS
  if (outcome.requeue && !again(state, frameId, componentIds, tries))
    console.error(`[propagation] frame ${frameId} kept changing; left for its own next write`, job.canvasId)
}

/** A turn's answer, or a rejection once it has gone unanswered for `turnTimeoutMs`. */
function answered<T>(run: (turn: FrameTurn) => T | Promise<T>): Promise<T> {
  const controller = new AbortController()
  const ms = turnTimeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<T>((resolve, reject) => {
    function start() {
      timer = setTimeout(() => {
        const error = new Error(`no answer within ${ms / 1000} s; the canvas goes on`)
        reject(error)
        controller.abort(error)
      }, ms)
    }
    start()
    const answer = run({
      signal: controller.signal,
      pauseForWorker() {
        clearTimeout(timer)
        return start
      },
    })
    void Promise.resolve(answer).then(resolve, reject)
  }).finally(() => clearTimeout(timer))
}

/** Put the frame back in the queue for another try; false once it has had its tries. */
function again(state: TaskState, frameId: string, componentIds: string[], tries = MAX_ATTEMPTS): boolean {
  const attempts = (state.attempts.get(frameId) ?? 0) + 1
  if (attempts >= tries) return false
  state.attempts.set(frameId, attempts)
  const waiting = state.todo.get(frameId)
  if (waiting) for (const id of componentIds) waiting.add(id)
  else state.todo.set(frameId, new Set(componentIds))
  return true
}

function defer(canvasId: string, task: FrameTask, frameId: string, componentIds: string[], actor: Actor) {
  let owed = deferred.get(frameId)
  if (!owed) deferred.set(frameId, (owed = { canvasId, tasks: new Map() }))
  const waiting = owed.tasks.get(task)
  if (waiting) {
    for (const id of componentIds) waiting.componentIds.add(id)
    waiting.actor = actor
  } else owed.tasks.set(task, { componentIds: new Set(componentIds), actor })
}

/** Resume deferred work even when a stream was abandoned. */
export function resumeFrame(frameId: string) {
  const owed = deferred.get(frameId)
  if (!owed) return
  deferred.delete(frameId)
  for (const [task, { componentIds, actor }] of owed.tasks)
    enqueue(task, owed.canvasId, [...componentIds], actor, { onlyFrameIds: [frameId] })
}

/** Frames with work kept for when they are free. */
export function deferredFrames(): string[] {
  return [...deferred.keys()]
}

/** One bad frame must not block other frames or canvases. */
function guarded<T>(what: string, canvasId: string, run: () => T): T | undefined {
  try {
    return run()
  } catch (error) {
    return skipped(what, canvasId, error)
  }
}

/** `guarded` for a turn that answers later: its rejection is said and skipped the same way. */
async function guardedLater<T>(what: string, canvasId: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch (error) {
    return skipped(what, canvasId, error)
  }
}

function skipped(what: string, canvasId: string, error: unknown): undefined {
  if (error instanceof WorkBudgetError) console.error(`[propagation] ${what} skipped: ${error.message}`)
  else console.error(`[propagation] ${what} failed; skipped`, canvasId, error)
  return undefined
}

function merged(earlier: DrainReport | undefined, later: DrainReport): DrainReport {
  if (!earlier) return later
  const frames = new Map(earlier.frames.map((frame) => [frame.id, frame]))
  for (const frame of later.frames)
    frames.set(frame.id, { ...frame, approvalLost: frame.approvalLost || !!frames.get(frame.id)?.approvalLost })
  return {
    components: [...new Set([...earlier.components, ...later.components])],
    frames: [...frames.values()],
    count: earlier.count + later.count,
  }
}

function finish(job: Job) {
  if (jobs.get(job.canvasId) !== job) return
  jobs.delete(job.canvasId)
  const at = ring.indexOf(job.canvasId)
  if (at !== -1) ring.splice(at, 1)
  job.release?.()
  for (const waiter of job.waiters) waiter(job.reports)
  if (jobs.size) return
  const waiting = idleWaiters
  idleWaiters = []
  for (const waiter of waiting) waiter()
}

/** Is this component waiting to be carried to frames of the canvas? */
export function isPending(canvasId: string, task: FrameTask, componentId: string): boolean {
  const state = jobs.get(canvasId)?.tasks.get(task)
  if (!state) return false
  if (state.inFlight?.has(componentId)) return true
  for (const waiting of state.todo.values()) if (waiting.has(componentId)) return true
  return false
}

/** How many frames of the canvas still wait for a visit. */
export function pendingFrames(canvasId: string): number {
  let frames = 0
  for (const state of jobs.get(canvasId)?.tasks.values() ?? []) frames += state.todo.size
  return frames
}

/** Resolves when the canvas has no work pending, with what its queue did since it last was idle. */
export function whenCanvasIdle(canvasId: string): Promise<DrainReports> {
  const job = jobs.get(canvasId)
  if (!job) return Promise.resolve({})
  return new Promise((resolve) => job.waiters.push(resolve))
}

/** Like whenCanvasIdle, but gives up after `ms`: false when work is still pending then. */
function settled(canvasIds: string[], ms: number): Promise<boolean> {
  const busy = canvasIds.filter((id) => jobs.has(id))
  if (!busy.length) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    void Promise.all(busy.map(whenCanvasIdle)).then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

/** How long a read that an agent uses to check its work waits for the canvas to settle. */
const READ_SETTLE_MS = 2000

/** Tools an agent checks a change with (a frame's HTML, a screenshot, an export): they wait
 *  a moment for queued work on their canvas, so the check sees the change it follows. */
const SETTLING_TOOLS: ReadonlySet<string> = new Set([
  'get_frame',
  'get_frame_screenshot',
  'export_frame',
  'get_frame_html',
  'inspect_frame',
  'screenshot_frame',
  /* the agent API's frame read (server/agents/routes/agentApi.ts) */
  'api frame.read',
])

export function settleForRead(tool: string, canvasIds: string[]): Promise<boolean> {
  return SETTLING_TOOLS.has(tool) ? settled(canvasIds, READ_SETTLE_MS) : Promise.resolve(true)
}

/** Resolves when no canvas has work pending. Tests await this where they used to read a
 *  synchronous result. */
export function whenIdle(): Promise<void> {
  if (!jobs.size) return Promise.resolve()
  return new Promise((resolve) => idleWaiters.push(resolve))
}
