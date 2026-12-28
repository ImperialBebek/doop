import { reportError } from '../../ops/errorReports.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'

/* the writes nobody awaits, while they run: what `settleWrites` waits for */
const unawaitedWrites = new Set<Promise<unknown>>()

export function swallow(p: Promise<unknown>, where = 'db.write') {
  const write = p.catch((err: unknown) => reportError(err, { where }))
  unawaitedWrites.add(write)
  void write.finally(() => unawaitedWrites.delete(write))
}

/* the writes a caller awaits (an operation's commit, a copy), while they run: `settleWrites` waits
   for them too, since the request that started one may have gone (its client disconnected) while
   its handler still awaits the write */
const awaitedWrites = new Set<Promise<unknown>>()

export function awaited<T>(p: Promise<T>): Promise<T> {
  const settled = p.then(
    () => undefined,
    () => undefined,
  )
  awaitedWrites.add(settled)
  void settled.finally(() => awaitedWrites.delete(settled))
  return p
}

/** Does this statement write rows? */
export const writes = (statement: string) => /\b(insert into|delete from|(?<!for )update)\b/i.test(statement)

let beforeWrite = () => {}

/** Have `ask` called before each statement that writes, by whoever makes it. It may refuse it by throwing. */
export function onWrite(ask: () => void) {
  beforeWrite = ask
}

/** drizzle tells its logger of every statement before it sends it, on Postgres and on PGlite. */
export const statementLogger = {
  logQuery(statement: string) {
    if (writes(statement)) beforeWrite()
  },
}

/** How long to wait before each retry of a failed component write. `untilStored` goes on at the last. */
export const WRITE_RETRIES_MS = [500, 5_000, 30_000]
/** How long `untilStored` tries for. */
const OUTAGE_MS = 60 * 60_000

/* a retry waiting out its delay: shutdown cuts the wait short, so the write gets its last try */
const retryWaits = new Set<() => void>()
let draining = false

export const pause = (ms: number) =>
  draining
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          retryWaits.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, ms)
        retryWaits.add(wake)
      })

/** Do work that nobody waits for over while Postgres does not take it (`RetryLaterError`), so that
 *  it outlasts an outage. At a shutdown it gets one last try. */
export async function untilStored<T>(work: () => Promise<T>): Promise<T> {
  const until = Date.now() + OUTAGE_MS
  for (let tried = 0; ; tried++) {
    const last = draining || Date.now() > until
    try {
      return await work()
    } catch (error) {
      if (last || !(error instanceof RetryLaterError)) throw error
    }
    await pause(WRITE_RETRIES_MS[tried] ?? WRITE_RETRIES_MS.at(-1)!)
  }
}

/* Failed writes since boot (`/healthz/store`), by table and, for the commits, as `operations`:
   `failed` counts every try that failed, `gaveUp` the writes that failed their last try and are
   only in memory now. */
const writeFailures = new Map<string, { failed: number; gaveUp: number }>()

export function noteFailedWrite(table: string, gaveUp: boolean) {
  const counts = writeFailures.get(table) ?? { failed: 0, gaveUp: 0 }
  counts.failed++
  if (gaveUp) counts.gaveUp++
  writeFailures.set(table, counts)
}

/** Failed database writes since boot, for `/healthz/store`. */
export function writeFailureCounts(): Record<string, { failed: number; gaveUp: number }> {
  return Object.fromEntries(writeFailures)
}

export function stopRetryDelays() {
  draining = true
  for (const wake of [...retryWaits]) wake()
}

export function writeCounts() {
  return { background: unawaitedWrites.size, awaited: awaitedWrites.size }
}

export function waitForWrites() {
  return Promise.allSettled([...unawaitedWrites, ...awaitedWrites])
}
