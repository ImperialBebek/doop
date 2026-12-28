import { recordUndo, restOn, unattended } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import type { AgentTask } from '../../../shared/types.ts'
import { prepend, dropKey } from './effects.ts'

/* ------------------------------------------------------------------ */
/* Agent tasks: every set_status becomes a task entry, so the client   */
/* can show a per-agent history of work (à la Cursor's agent panel),   */
/* not just the current status. A new status completes the previous.   */
/* ------------------------------------------------------------------ */

const taskLog = new Map<string, AgentTask[]>() // canvasId -> tasks (newest first)

/* A canvas's tasks are in memory while it is open: read when something first opens
   it (`loadTasks`, through store.loadContent) or first asks for them, changed there and stored with
   the operation that changed them, and dropped once it has been left alone (`evictTasks`). The
   public actions load them first through onTasks. Synchronous helpers inside the action modules assume they are loaded. */

/** canvases whose tasks are in memory -> when something last asked for them */
const tasksUsed = new Map<string, number>()
const tasksReading = new Map<string, Promise<void>>()

/** The canvas's tasks in memory: read from the database the first time, shared
 *  by concurrent calls, kept until the canvas is left alone. Undefined when they are in memory
 *  already (which counts as asking for them), for a caller that goes on at once when it can. */
function tasksGate(canvasId: string): Promise<void> | undefined {
  if (tasksUsed.has(canvasId)) {
    tasksUsed.set(canvasId, Date.now())
    return undefined
  }
  if (!store.getCanvas(canvasId)) return undefined
  let reading = tasksReading.get(canvasId)
  if (!reading) {
    reading = persist
      .readTasks(canvasId)
      .then((read) => {
        if (!tasksUsed.has(canvasId) && store.getCanvas(canvasId)) takeTasks(canvasId, read)
      })
      .finally(() => tasksReading.delete(canvasId))
    tasksReading.set(canvasId, reading)
  }
  return reading
}

function loadTasks(canvasId: string): Promise<void> {
  return tasksGate(canvasId) ?? Promise.resolve()
}

/** The tasks read for a canvas, joined to what memory gained meanwhile (a card
 *  queued, a status posted before the read came back): those records stay the same objects,
 *  since runs hold on to the cards they claimed, and the list stays the same array. */
function takeTasks(canvasId: string, stored: AgentTask[]) {
  const list = taskLog.get(canvasId) ?? []
  const ids = new Set(list.map((task) => task.id))
  const joined = [...list, ...stored.filter((task) => !ids.has(task.id))].sort((a, b) => b.startedAt - a.startedAt)
  list.length = 0
  list.push(...joined)
  taskLog.set(canvasId, trimTaskLog(list))
  tasksUsed.set(canvasId, Date.now())
}

/** Drop the tasks of canvases `idle` passes: nobody has asked for them for a while,
 *  nothing has the canvas open and no change of it is still being stored. */
function evictTasks(idle: (canvasId: string, usedAt: number) => boolean) {
  for (const [canvasId, usedAt] of tasksUsed) {
    /* a canvas deleted, or dropped from memory, lets its tasks go */
    if (store.canvasIfLoaded(canvasId) && !idle(canvasId, usedAt)) continue
    taskLog.delete(canvasId)
    tasksUsed.delete(canvasId)
  }
}

/** Wired by server/bootstrap.ts: a canvas's tasks are read with its content and let go with it
 *  (store.keepPerCanvas). */
export const logsKeeper = { load: tasksGate, evict: evictTasks }

/** How many canvases have their tasks in memory, for `/healthz/store`. */
export function tasksInMemory(): number {
  return tasksUsed.size
}

/** A canvas's tasks, newest first, as memory holds them (`loadTasks` first). */
export function tasksNow(canvasId: string): AgentTask[] {
  return taskLog.get(canvasId) ?? []
}

/** Put new cards at the head of the canvas's task log (the last given ends up first) and
 *  trim it; undone, they are out of it again and what the trim dropped is back. */
export function enqueueCards(canvasId: string, cards: AgentTask[]) {
  for (const card of cards) prepend(taskLog, canvasId, card, Infinity)
  const list = tasksNow(canvasId)
  const before = [...list]
  trimTaskLog(list)
  const dropped = before.filter((task) => !list.includes(task))
  if (!dropped.length) return
  recordUndo(() => {
    list.push(...dropped)
    list.sort((a, b) => b.startedAt - a.startedAt)
  })
}

const TASK_LOG_CAP = 100

/** Keep the task log at its cap without losing open work: the oldest FINISHED
 *  tasks go first, so a bulk import can never push a queued, claimed or
 *  failed card off the board. Open cards past the cap are kept as well. */
export function trimTaskLog(list: AgentTask[]): AgentTask[] {
  if (list.length <= TASK_LOG_CAP) return list
  const isOpen = (t: AgentTask) => !!t.queuedBy && !t.endedAt
  let room = TASK_LOG_CAP - list.filter(isOpen).length
  const kept: AgentTask[] = []
  for (const t of list) {
    if (isOpen(t)) kept.push(t)
    else if (room > 0) {
      kept.push(t)
      room--
    }
  }
  list.length = 0
  list.push(...kept)
  return list
}

/* ------------------------------------------------------------------ */
/* The way in from outside this module: every read and change of a     */
/* canvas's tasks first has them in memory (`loadTasks`), so a caller  */
/* cannot see an empty board because nothing loaded it.                */
/* ------------------------------------------------------------------ */

/** A look (`run`) at the canvas's tasks once they are in memory, the canvas opened
 *  first when it is not (a job or a timer that names a canvas left idle: store.open). */
export function fromTasks<A extends unknown[], R>(run: (canvasId: string, ...args: A) => R) {
  return async (canvasId: string, ...args: A): Promise<R> => {
    if (!store.canvasIfLoaded(canvasId)) await store.open(canvasId)
    await loadTasks(canvasId)
    return run(canvasId, ...args)
  }
}

/** `fromTasks` for a change of them: part of the operation that asks for it; for a job or a
 *  timer, one of its own (`unattended`). That waits for what is on its way there also when it
 *  finds nothing left to do: the change that left it nothing may yet be undone. */
export function onTasks<A extends unknown[], R>(run: (canvasId: string, ...args: A) => R) {
  const change = fromTasks(run)
  return (canvasId: string, ...args: A): Promise<R> =>
    unattended(() => {
      restOn(canvasId)
      return change(canvasId, ...args)
    })
}

/** A test's fixture: these canvases' whole logs, as if read. */
export function hydrateLogs(data: { tasks: Map<string, AgentTask[]> }) {
  for (const [canvasId, list] of data.tasks) {
    taskLog.set(canvasId, list)
    tasksUsed.set(canvasId, Date.now())
  }
}

export function dropTaskLogs(canvasId: string) {
  dropKey(taskLog, canvasId)
}

export function prependTask(canvasId: string, task: AgentTask) {
  prepend(taskLog, canvasId, task)
}
