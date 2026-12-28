import { AsyncLocalStorage } from 'node:async_hooks'
import { afterCommitsOn, Change, commitChange, resting, undo, type Entry, type Rollback } from './commitQueue.ts'
import { awaited, onWrite, untilStored } from './lifecycle.ts'
import type { RowBatch } from './rowBatch.ts'
import { env } from '../../env.ts'

/**
 * One write boundary per operation. A write changes memory at once (the engine
 * reads its own writes) and records how to undo it; the rows it changes, and
 * everything else that leaves the process (a room broadcast, an event, a queued
 * job), wait in order for the commit. An operation that throws, a WorkBudgetError
 * above all, is undone in reverse and its queue dropped: nobody was told, nothing
 * was stored, memory is as it was. One that returns stores its rows and then
 * sends its queue (server/db/writes/commitQueue.ts), and is over once Postgres has the
 * rows: when it does not take them the operation is undone too, and fails.
 *
 * It ends well only when everything its answer rests on is stored: its own
 * checkpoints, and what others had on their way on the canvases it speaks of
 * (`restOn`), also when it changed nothing or threw. But it fails for others'
 * changes only when nothing it was asked for stays: once some of that is stored
 * (by a checkpoint, at once: `keep`, or elsewhere: `stand`), what becomes of those
 * neither undoes nor fails it.
 *
 * `transaction` is the boundary. `runOperation` opens one (server/canvas/workBudget.ts),
 * so an MCP tool call, a resident tool call and each frame of the propagation
 * queue are one each; the HTTP middleware opens one per request by hand
 * (`openTransaction`) and settles it as the response starts. Inside an open
 * transaction another `transaction` is a savepoint: it undoes its own part when
 * it throws, and otherwise waits for the outer commit.
 *
 * What it does not give is isolation. Memory holds an open transaction's writes,
 * so anything else that runs while it awaits reads them, and stores them when they
 * are in a row it stores itself (the canvas's own: an undo does not reach that one
 * until its next change). An undo therefore checks that what it would put back is
 * still its own write (store.ts), and a tool that awaits a slow call sub-commits
 * first (`checkpoint`), so it holds nothing open across the wait.
 */

class Journal {
  private change = new Change(this)
  /** entries already committed by a checkpoint: a savepoint's mark counts from the start */
  private committed = 0
  private keys = new Map<string, number>()
  /** the last checkpoint's commit, while it is on its way: was it stored? */
  private landing: Promise<boolean> | undefined
  readonly rests = new Set<string>()
  private over = false
  open = true
  yielded = false
  /** something it was asked for is stored already, and stays */
  kept = false
  stands = false
  /** it was undone although it had not thrown: Postgres did not take a change it was made on top of, or a checkpoint of its own */
  failure: Error | undefined
  /** what it may have read of a canvas it rests on was undone while it was at work */
  misled: Error | undefined

  readonly outside?: string

  constructor(outside?: string) {
    this.outside = outside
  }

  mark(): number {
    return this.committed + this.change.entries.length
  }

  add(entry: Entry, { canvasId, key }: { canvasId?: string; key?: string } = {}) {
    if (key !== undefined) {
      if (this.keys.has(key)) return
      this.keys.set(key, this.mark())
    }
    this.change.add(entry, canvasId)
  }

  restOn(canvasId: string) {
    this.rests.add(canvasId)
    resting.add(this)
  }

  stand() {
    this.kept = this.stands = true
  }

  /** Does anything of it stay, stored by now or with its commit? */
  private stays(): boolean {
    return this.kept || this.change.entries.some(({ undo }) => !undo)
  }

  /** Not inside this journal: after a checkpoint it is open again, and what follows a commit, or
   *  an undo, is not part of what comes after. */
  private apart<T>(work: () => T): T {
    return scope.run(this.outside === undefined ? undefined : { outside: this.outside }, work)
  }

  /** Store and send what was done since the last commit, and forget how to undo it. */
  private store(): Promise<void> | undefined {
    const change = this.change
    for (const canvasId of this.rests) change.add({}, canvasId)
    if (this.landing) change.add({})
    this.change = new Change(this)
    this.committed += change.entries.length
    this.keys.clear()
    return this.apart(() => commitChange(change, () => settled(change.entries), this.landing))
  }

  private close() {
    this.open = false
    resting.delete(this)
  }

  /** The end, also of one that was rolled back. Undefined when there is nothing to wait for; else it
   *  rejects when the operation, or what its answer rests on, was undone instead. */
  commit(): Promise<void> | undefined {
    if (this.over) return undefined
    this.over = true
    this.close()
    /* one that changed something has more to say than what it read */
    const failure = this.failure ?? (this.stays() ? undefined : this.misled)
    if (!failure) return this.store()
    this.takeBack()
    return Promise.reject(failure)
  }

  /** Commit what is done so far and stay open for the rest. */
  checkpoint(): Promise<void> | undefined {
    const stays = this.stays()
    const stored = this.store()
    if (!stored) this.kept = stays
    const landing = stored?.then(
      () => {
        this.kept ||= stays
        return true
      },
      () => false,
    )
    this.landing = landing
    void landing?.then(() => {
      if (this.landing === landing) this.landing = undefined
    })
    return stored
  }

  rollback() {
    if (!this.open) return
    this.close()
    this.takeBack()
  }

  private takeBack() {
    this.apart(() => undo(this.change.take(), this.yielded))
  }

  /** Undo back to a savepoint. What a checkpoint committed since stays committed. */
  rollbackTo(mark: number) {
    if (!this.open) return
    const entries = this.change.take(Math.max(0, mark - this.committed))
    for (const [key, at] of this.keys) if (at >= mark) this.keys.delete(key)
    this.apart(() => undo(entries, this.yielded, this.keys))
  }
}

/** What these send once their rows are stored, as it stands now. */
function settled(entries: readonly Entry[]): () => void {
  const effects = entries.map(({ effect }) => effect && attempt(effect, 'an effect could not be settled'))
  return () => {
    for (const effect of effects) if (effect) attempt(effect, 'an effect failed after its commit')
    for (const { post } of entries) if (post) attempt(() => transaction(post), 'work after a commit failed')
  }
}

/** The change is made and stays: one failed send must not hold back the rest. */
function attempt<T>(work: () => T, failure: string): T | undefined {
  try {
    return work()
  } catch (error) {
    console.error(`[journal] ${failure}`, error)
    return undefined
  }
}

/** Marks work as deliberately outside any operation: each write commits by itself. */
interface Outside {
  outside: string
}

const scope = new AsyncLocalStorage<Journal | Outside | undefined>()

/** The operation this runs in, while it can still write. One that was undone from outside is refused
 *  here, before its next write changes memory. */
function openJournal(): Journal | undefined {
  const current = scope.getStore()
  if (!(current instanceof Journal) || !current.open) return undefined
  if (current.failure) throw current.failure
  return current
}

function outsideMark(): string | undefined {
  return scope.getStore()?.outside
}

/** Is a write here part of a transaction that can still be undone? */
export function inTransaction(): boolean {
  return openJournal() !== undefined
}

/**
 * Run `work` as one unit: all of it lands, or none of it. At the top level it
 * commits when the work returns (for a promise, when it resolves, and the promise
 * answered here waits for the rows to be stored) and is undone when it throws.
 * Work that is not a promise is answered at once, with its rows on their way: whoever
 * needs to know that they were stored makes it `async`. Inside an open transaction
 * it is a savepoint of that one. Savepoints nest; two must not run side by side in
 * one transaction.
 */
export function transaction<T>(work: () => T): T {
  const parent = openJournal()
  if (parent) {
    const mark = parent.mark()
    let nested: T
    try {
      nested = work()
    } catch (error) {
      parent.rollbackTo(mark)
      throw error
    }
    if (!(nested instanceof Promise)) return nested
    return nested.catch((error: unknown) => {
      parent.rollbackTo(mark)
      throw error
    }) as T
  }
  const journal = new Journal(outsideMark())
  let result: T
  try {
    result = scope.run(journal, work)
  } catch (error) {
    journal.rollback()
    throw error
  }
  if (!(result instanceof Promise)) {
    /* a failure is logged where it happens, and undone like any other */
    journal.commit()?.catch(() => {})
    return result
  }
  journal.yielded = true
  return result.then(
    async (value: unknown) => {
      await journal.commit()
      return value
    },
    async (error: unknown) => {
      journal.rollback()
      await journal.commit()
      throw error
    },
  ) as T
}

/**
 * A savepoint for code that turns a failure into a returned value instead of letting it
 * out: `undo()` in its catch takes back what was done since. Nothing with no transaction
 * open. Prefer `transaction`, which does this for whatever throws out of it.
 */
export function savepoint(): { undo(): void } {
  const journal = openJournal()
  if (!journal) return { undo() {} }
  const mark = journal.mark()
  return { undo: () => journal.rollbackTo(mark) }
}

/** A function whose every call is one unit: all of it lands or none of it. Inside an
 *  operation it is a savepoint of that operation; called with none open (a job, a test) it
 *  commits by itself. */
export const atomic =
  <A extends unknown[], R>(work: (...args: A) => R) =>
  (...args: A): R =>
    transaction(() => work(...args))

/**
 * An operation that nobody waits for the answer of (a job's, a timer's). There is no one to tell
 * that Postgres did not take it, so it is done over from the start until it does (`untilStored`):
 * `work` may do nothing that an undo does not take back. Inside an operation it is part of that,
 * whose caller is told.
 */
export async function unattended<T>(work: () => Promise<T>): Promise<T> {
  return inTransaction() ? work() : awaited(untilStored(() => transaction(work)))
}

export interface OpenTransaction {
  readonly open: boolean
  run<T>(work: () => T): T
  /** Undefined when there was nothing to wait for; else it rejects when the change was not
   *  stored, and was undone. After a rollback it waits for what the answer rests on. */
  commit(): Promise<void> | undefined
  rollback(): void
}

/** A transaction whose end is the caller's to call: an HTTP request commits when its
 *  response starts, and is undone when its handler threw instead. Settling twice is nothing. */
export function openTransaction(): OpenTransaction {
  const journal = new Journal(outsideMark())
  journal.yielded = true
  return {
    get open() {
      return journal.open
    },
    run: (work) => scope.run(journal, work),
    commit: () => journal.commit(),
    rollback: () => journal.rollback(),
  }
}

/** The operation's answer says how this canvas is, if only that a change was made already: it waits
 *  for what is on its way there when the operation ends, and fails when that is undone. */
export function restOn(canvasId: string) {
  openJournal()?.restOn(canvasId)
}

/** Called before the operation has something stored elsewhere (on a canvas's actor, by an operation or a
 *  transaction of its own): from here on nothing that happens to other changes, or to its rows, undoes it or
 *  fails it. Rows that Postgres does not take are stored later. One that was undone already is refused
 *  here, as before any other write. */
export function stand() {
  openJournal()?.stand()
}

/** Refuses to go on when something the operation may have read on a canvas it rests on was undone since, before
 *  anything is stored elsewhere on top of that. Not when something it was asked for is stored already. */
export function mustHold() {
  const journal = openJournal()
  if (journal?.misled && !journal.kept) throw journal.misled
}

/** Called before the operation stores something it was asked for at once, not with its commit (an invitation, an
 *  upload, a copy), or as it learns that this is stored (a property edit): from here on nothing that happens to
 *  other changes undoes it or fails it. Whatever else it
 *  writes at once (the pictures in a frame it saves, a token renewed elsewhere) does not call this: nobody sees
 *  that when the rest is undone, and must not be told "done" for it. */
export function keep() {
  const current = scope.getStore()
  if (current instanceof Journal && current.open) current.kept = true
}

/* A row written at once would stay: an operation that was undone already writes none. */
onWrite(openJournal)

/** How to take back the change just made to memory, should the transaction be undone. */
export function recordUndo(undo: (rollback: Rollback) => void) {
  openJournal()?.add({ undo })
}

/**
 * A row to store at the commit, with everything else the operation changed: `put` adds it to the
 * batch, as it is by then. Under a `key` it is asked for once. With no transaction open it is an
 * operation of its own.
 */
export function storeRow(canvasId: string, put: (rows: RowBatch) => void, key?: string) {
  const journal = openJournal()
  if (journal) return journal.add({ row: put }, { canvasId, key })
  requireBoundary('a row write')
  transaction(() => storeRow(canvasId, put))
}

/**
 * Something that leaves the process (a frame to save, a queued job): it waits for the
 * commit, and is dropped when the transaction is undone. With no transaction open it runs
 * now. Under a `key` it is queued once, where it was first asked for: for a write that
 * stores the latest state whenever it runs, so asking twice is one write.
 */
export function afterCommit(effect: () => void, key?: string) {
  atCommit(() => effect, key)
}

/**
 * `afterCommit` for what depends on a record: others go on changing it while the rows are on their
 * way, and may be undone. `settle` runs as the commit is made, when the rows are taken, and answers
 * what to do once they are stored, if anything.
 */
export function atCommit(settle: () => (() => void) | undefined, key?: string) {
  const journal = openJournal()
  if (journal) journal.add({ effect: settle }, { key })
  else settle()?.()
}

/** `atCommit` for what a canvas's room hears: never before what was committed there ahead of it. */
export function atCommitOn(canvasId: string, settle: () => () => void) {
  const journal = openJournal()
  if (journal) journal.add({ effect: settle }, { canvasId })
  else afterCommitsOn(canvasId, settle)
}

/** Work that follows a commit and writes on its own account: it runs once everything
 *  queued has been sent, as a transaction of its own, so it cannot undo what it follows.
 *  With no transaction open it runs now. */
export function postCommit(work: () => void) {
  const journal = openJournal()
  if (journal) journal.add({ post: work })
  else work()
}

/**
 * Sub-commit: what the operation has done so far is stored and sent and stays, whatever happens to
 * the rest. For an operation meant to keep partial progress, and before an await on
 * something slow, so nothing is held back (or left open to be undone) across the wait. Awaited, it
 * rejects when that was not stored; the operation is over then, awaited or not.
 */
export function checkpoint(): Promise<void> | undefined {
  return openJournal()?.checkpoint()
}

/** Run `work` with no transaction around it, whatever it was started from: a queue's tick
 *  scheduled inside a request must not join that request. Nor may what tells of a change that is
 *  stored already: queued with the request (`afterCommit`), it is dropped when that fails later. */
export function detached<T>(work: () => T): T {
  return scope.run(undefined, work)
}

/**
 * Run `work` as deliberately outside any operation: a boot step, a long job that shows its
 * progress as it goes. Each write inside commits by itself (or with the `transaction` it
 * is in); `reason` is for whoever reads the call.
 */
export function outsideOperation<T>(reason: string, work: () => T): T {
  return scope.run({ outside: reason }, work)
}

export class WriteBoundaryError extends Error {
  constructor(what: string) {
    super(
      `${what} ran outside any write boundary: open one (runOperation, transaction) around the work, or mark it with outsideOperation(reason, …) if each write is meant to commit by itself`,
    )
    this.name = 'WriteBoundaryError'
  }
}

type BoundaryCheck = 'off' | 'warn' | 'throw'

function boundaryCheck(): BoundaryCheck {
  if (env.DOOP_WRITE_BOUNDARY) return env.DOOP_WRITE_BOUNDARY
  return env.NODE_ENV === 'development' ? 'warn' : 'off'
}

const warned = new Set<string>()

/**
 * Called by every store write: it must be inside a transaction, or marked as outside one.
 * A write that is neither has escaped the all-or-nothing guarantee without anyone deciding
 * so (a timer, a job continuing after its request was answered). DOOP_WRITE_BOUNDARY says
 * what happens then.
 */
export function requireBoundary(what: string) {
  /* asked first: it refuses an operation that was undone from outside, whatever the check */
  if (openJournal() || outsideMark()) return
  const check = boundaryCheck()
  if (check === 'off') return
  const error = new WriteBoundaryError(what)
  if (check === 'throw') throw error
  if (warned.has(what)) return
  warned.add(what)
  console.error(`[write-boundary] ${error.message}`, error.stack)
}
