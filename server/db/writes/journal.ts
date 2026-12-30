import { AsyncLocalStorage } from 'node:async_hooks'
import { afterCommitsOn, Change, commitChange, resting, undo, type Entry, type Rollback } from './commitQueue.ts'
import { awaited, onWrite, untilStored } from './lifecycle.ts'
import type { RowBatch } from './rowBatch.ts'
import { env } from '../../env.ts'

/**
 * Transactions do not isolate memory. Later work can observe uncommitted changes, so undo must check that it
 * still owns what it restores. Defer externally visible effects until the corresponding rows are stored.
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
 * Use async work when the caller must wait for persistence. Synchronous work may return before storage finishes.
 * Nested calls are savepoints and must not run concurrently within one transaction.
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

/** Use explicit rollback when handling a failure as a return value. Thrown errors are handled by transaction. */
export function savepoint(): { undo(): void } {
  const journal = openJournal()
  if (!journal) return { undo() {} }
  const mark = journal.mark()
  return { undo: () => journal.rollbackTo(mark) }
}

export const atomic =
  <A extends unknown[], R>(work: (...args: A) => R) =>
  (...args: A): R =>
    transaction(() => work(...args))

/** Background work may be retried from the beginning. All effects must be reversible or deferred until commit. */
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

/** Capture the row at commit time. A key deduplicates entries within the transaction. */
export function storeRow(canvasId: string, put: (rows: RowBatch) => void, key?: string) {
  const journal = openJournal()
  if (journal) return journal.add({ row: put }, { canvasId, key })
  requireBoundary('a row write')
  transaction(() => storeRow(canvasId, put))
}

/**
 * Defer effects until storage succeeds. Without a transaction they run immediately. A repeated key keeps its
 * first place in the queue.
 */
export function afterCommit(effect: () => void, key?: string) {
  atCommit(() => effect, key)
}

/** Snapshot mutable records when the rows are collected. They may change again before storage finishes. */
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
 * Checkpoint before a slow wait when partial progress should survive a later failure. A failed checkpoint ends
 * the operation.
 */
export function checkpoint(): Promise<void> | undefined {
  return openJournal()?.checkpoint()
}

/** A scheduled job must not inherit the request's open transaction. */
export function detached<T>(work: () => T): T {
  return scope.run(undefined, work)
}

/** Each write commits independently unless it opens its own transaction. */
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

/** Detect writes that escape their operation, such as a timer firing after its request ended. */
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
