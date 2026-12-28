import { awaited, noteFailedWrite, untilStored } from './lifecycle.ts'
import { RowBatch } from './rowBatch.ts'
import { reportError } from '../../ops/errorReports.ts'
import { NotSaved } from './notSaved.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'

/**
 * The commits of operations (server/db/writes/journal.ts) on their way to Postgres.
 *
 * A commit stores its operation's rows, and only then sends what else waited for it: the room
 * hears, frames are queued for saving, the caller is answered. Commits on one canvas go one at a
 * time, in the order they were made, so two changes of a row land in that order and the room hears
 * of them in it. What is stored and what is said are both settled as the commit is made: memory goes
 * on changing while they are on their way.
 *
 * Until then the change is in memory only, where others read it and build on it. So a commit that
 * Postgres does not take is undone with everything done on its canvases since, newest first, and
 * the operations behind those changes fail with it. Nothing is sent again from here: whoever asked
 * for the change is told that nothing was changed, and can ask again. Only the operation whose rows
 * Postgres cannot hold hears that; the ones undone with it may be made again as they were.
 *
 * An operation that has stored something it was asked for is neither undone nor failed for others' changes: its
 * rows are stored as they are without those. One that stands (`stand` in server/db/writes/journal.ts) is not
 * undone for its own rows either, since they only follow what is stored elsewhere: the ones Postgres does
 * not take are stored later (`owe`).
 */

export interface Entry {
  undo?: (rollback: Rollback) => void
  /** adds a row to what the commit stores */
  row?: (rows: RowBatch) => void
  /** settles, as the commit is made too, what to do once the rows are stored */
  effect?: () => (() => void) | undefined
  post?: () => void
}

export interface Rollback {
  /** the transaction had awaited: a timer may have run between its write and now */
  yielded: boolean
  /** Put a stored row right, once every undo has run: a repair made in the middle could
   *  store state that a later undo takes away (a frame the same transaction created).
   *  One per key: the last one asked for runs. */
  repair: (key: string, write: () => void) => void
}

/** Changes that can still be undone: of an operation at work, or committed and not stored yet. */
const unsettled = new Set<Change>()
/** canvas -> when the last commit made there is over: stored and sent (true), or undone */
const lastCommits = new Map<string, Promise<boolean>>()
/** changes that stand -> their rows that Postgres has yet to take */
const owed = new Map<Change, RowBatch>()
let entriesMade = 0
let commitsMade = 0

/** `at` counts what every operation did, in order. */
type MadeEntry = Entry & { at: number }

interface Operation {
  failure: Error | undefined
  /** why what it may have read was undone, while it was at work */
  misled: Error | undefined
  /** something it was asked for is stored already, and stays */
  readonly kept: boolean
  readonly stands: boolean
  /** canvases its answer speaks of */
  readonly rests: ReadonlySet<string>
}

/** Operations at work whose answer rests on a canvas. */
export const resting = new Set<Operation>()

/** What an operation did since it began, or since its last checkpoint: stored, sent or undone as one. */
export class Change {
  entries: MadeEntry[] = []
  readonly canvases = new Set<string>()
  /** its place among the commits: after all of them while its operation is at work */
  turn = Infinity
  /** why it was undone after all; the operation, which is over then, is told the same */
  failure: Error | undefined
  readonly operation: Operation

  constructor(operation: Operation) {
    this.operation = operation
  }

  /** An empty entry rests on what is on its way there: undone with it. */
  add(entry: Entry, canvasId?: string) {
    this.entries.push({ ...entry, at: ++entriesMade })
    if (canvasId !== undefined) this.canvases.add(canvasId)
    unsettled.add(this)
  }

  /** Take out what was added from `start` on. */
  take(start = 0): MadeEntry[] {
    const taken = this.entries.splice(start)
    if (!this.entries.length) unsettled.delete(this)
    return taken
  }

  /** The rows it changed, as they are now. */
  rows(): RowBatch {
    const rows = new RowBatch()
    for (const { row } of this.entries) row?.(rows)
    return rows
  }
}

/**
 * Store a change's rows and then send the rest of it, as `settle` answers it now, after the commits
 * ahead of it on its canvases and after `earlier`. Undefined when that is done already, as it is with
 * no row to store and nothing ahead; the promise rejects once the change was undone instead.
 */
export function commitChange(
  change: Change,
  settle: () => () => void,
  earlier?: Promise<boolean>,
): Promise<void> | undefined {
  let rows: RowBatch
  try {
    rows = change.rows()
  } catch (error) {
    takeBack(change, error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  const send = settle()
  const ahead = commitsOn(change.canvases)
  if (earlier) ahead.push(earlier)
  if (rows.empty && !ahead.length) {
    unsettled.delete(change)
    send()
    return undefined
  }
  change.turn = ++commitsMade
  const landing = land(change, { rows, send, settle }, ahead)
  for (const canvasId of change.canvases) holdTurn(canvasId, landing)
  return awaited(landing)
}

interface Settled {
  rows: RowBatch
  send: () => void
  settle: () => () => void
}

async function land(change: Change, { rows, send, settle }: Settled, ahead: Promise<boolean>[]) {
  const stored = await Promise.all(ahead)
  if (change.failure) throw change.failure
  if (change.operation.kept && stored.includes(false)) {
    /* what it was made on top of was undone, and it was not: as things are without that */
    rows = change.rows()
    send = settle()
  }
  let refused = false
  try {
    await rows.store()
  } catch (error) {
    const failure = refusalOf(error, [...change.canvases][0])
    if (!change.operation.stands) {
      takeBack(change, failure)
      throw failure
    }
    refused = true
  }
  /* newer than what others owe, whether they are stored now or later themselves */
  for (const [other, left] of owed) if (shareCanvas(other, change)) left.giveWay(rows)
  if (refused) owe(change, rows)
  unsettled.delete(change)
  send()
}

/** Store the rows of a change that stands later, once Postgres takes them: in the canvases' order,
 *  without the ones that a commit made since has stored newer. */
function owe(change: Change, rows: RowBatch) {
  owed.set(change, rows)
  const canvasIds = [...change.canvases]
  const store = () =>
    rows.store().catch((error: unknown) => {
      throw refusalOf(error, canvasIds[0])
    })
  void awaited(untilStored(() => inCanvasOrder(canvasIds, store)))
    .catch(() => noteFailedWrite('operations', true))
    .finally(() => owed.delete(change))
}

/** The canvas is deleted: rows still owed would bring it back. */
export function forgetOwed(canvasId: string) {
  for (const [change, rows] of owed) if (change.canvases.has(canvasId)) rows.clear()
}

/** The last commits made on these canvases that are not over. */
function commitsOn(canvasIds: Iterable<string>): Promise<boolean>[] {
  return [...canvasIds].flatMap((id) => lastCommits.get(id) ?? [])
}

/** Over once the last commit made on the canvas is, stored or undone. */
export const lastCommit = (canvasId: string) => lastCommits.get(canvasId)

/** Later commits on the canvas wait for `turn`, however it ends. */
function holdTurn(canvasId: string, turn: Promise<unknown>) {
  const over = turn.then(
    () => true,
    () => false,
  )
  lastCommits.set(canvasId, over)
  void over.then(() => lastCommits.get(canvasId) === over && lastCommits.delete(canvasId))
}

/** Undo a change that was not stored, and every change made on top of it: by the same operation, or by one of
 *  which nothing is stored yet. */
function takeBack(change: Change, failure: Error) {
  const taken = new Set([change])
  const stays = ({ operation }: Change) => operation.kept && operation !== change.operation
  for (const one of taken) for (const other of unsettled) if (!stays(other) && madeOnTopOf(other, one)) taken.add(other)
  const entries = [...taken].flatMap((one) => one.take()).sort((a, b) => a.at - b.at)
  const again = failure instanceof NotSaved ? failure : new NotSaved(failure, { resend: true })
  for (const one of taken) one.failure = one.operation.failure = one.operation === change.operation ? failure : again
  for (const one of resting) if ([...taken].some(({ canvases }) => meet(canvases, one.rests))) one.misled = again
  undo(entries, true)
}

function madeOnTopOf(later: Change, earlier: Change): boolean {
  if (later.operation !== earlier.operation && !shareCanvas(later, earlier)) return false
  return later.turn === Infinity
    ? (later.entries.at(-1)?.at ?? 0) > (earlier.entries[0]?.at ?? Infinity)
    : later.turn > earlier.turn
}

const meet = (some: ReadonlySet<string>, others: ReadonlySet<string>) => [...some].some((id) => others.has(id))
const shareCanvas = (one: Change, other: Change) => meet(one.canvases, other.canvases)

/** Take back what these entries did, the last first. A row under one of the keys in `pending` needs no repair: the
 *  operation goes on and stores it at its commit, if it comes to that. */
export function undo(entries: Entry[], yielded: boolean, pending?: ReadonlyMap<string, unknown>) {
  const repairs = new Map<string, () => void>()
  const rollback: Rollback = {
    yielded,
    repair: (key, write) => {
      repairs.delete(key)
      repairs.set(key, write)
    },
  }
  for (const entry of entries.reverse()) {
    if (!entry.undo) continue
    try {
      entry.undo(rollback)
    } catch (error) {
      console.error('[journal] an undo failed; the rest are still undone', error)
    }
  }
  for (const [key, write] of repairs) {
    if (pending?.has(key)) continue
    try {
      write()
    } catch (error) {
      console.error('[journal] a repair after an undo failed', error)
    }
  }
}

/** What to tell whoever asked for a write that failed. SQLSTATE classes 22 and 23 are about the row
 *  itself (a number out of its column's range, one that others still need), which sending it again does
 *  not change; any other failure may pass, and the whole operation was undone, so the same request can
 *  come again by itself. */
function refusalOf(error: unknown, canvasId?: string): Error {
  noteFailedWrite('operations', false)
  const cause = (error instanceof Error && error.cause) || error
  const { code, message } = cause as { code?: unknown; message?: unknown }
  if (typeof code === 'string' && /^2[23]/.test(code)) {
    console.error('[journal] Postgres does not take what an operation wrote', canvasId, cause)
    return new WriteRefusedError(`Refused, nothing was changed: the database cannot store this (${String(message)}).`)
  }
  reportError(cause, { where: 'db.commit', canvasId })
  return new NotSaved(cause, { resend: true })
}

/** Do what `settle` answers now once what was committed on the canvas so far is sent: at once when
 *  nothing is on its way. When that was undone instead, it is settled again, as things are then. */
export function afterCommitsOn(canvasId: string, settle: () => () => void) {
  const ahead = lastCommits.get(canvasId)
  const send = settle()
  if (ahead) void ahead.then((stored) => (stored ? send() : settle()()))
  else send()
}

/** Is a commit on this canvas on its way, or are rows of one still to be stored? Memory then holds
 *  what Postgres does not. */
export function committing(canvasId: string): boolean {
  return lastCommits.has(canvasId) || [...owed.keys()].some(({ canvases }) => canvases.has(canvasId))
}

/** Run an awaited write of the canvases' rows in its place among the commits: after those made so
 *  far, stored or undone, and before the ones that follow. */
export function inCanvasOrder<T>(canvasIds: readonly string[], write: () => Promise<T>): Promise<T> {
  const turn = Promise.all(commitsOn(canvasIds)).then(write)
  for (const canvasId of canvasIds) holdTurn(canvasId, turn)
  return awaited(turn)
}
