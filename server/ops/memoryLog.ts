import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { store } from '../canvas/store.ts'

function memoryLine(): string {
  const { heapUsed, rss } = process.memoryUsage()
  const { canvases, loaded, pages } = store.stats()
  const mb = (bytes: number) => count(Math.round(bytes / 2 ** 20))
  return `[memory] heap ${mb(heapUsed)} MB, rss ${mb(rss)} MB, ${count(canvases)} canvases (${count(loaded)} with pages loaded), ${count(pages)} pages`
}

const count = (value: number) => value.toLocaleString('en-US')

/** the counters `pg`'s Pool keeps */
interface PoolCounts {
  readonly totalCount: number
  readonly idleCount: number
  readonly waitingCount: number
}

export interface LoadSources {
  /** the database pool (`dbPool()`); none on PGlite, which runs one query at a time */
  pool?: PoolCounts
  /** the WebSockets open now */
  sockets: () => number
}

/** how often the pool's queue is looked at: the rush of rejoins after a deploy lasts a minute or two */
const POOL_SAMPLE_MS = 1000
/** the delay histogram's tick; an idle loop reads about this much */
const DELAY_RESOLUTION_MS = 20

/* One long stall contributes just one sample, so it can disappear from the 99th percentile. */
export function loadMeter(sources: LoadSources): { sample: () => void; read: () => string } {
  const delay = monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS })
  delay.enable()
  let utilisedSince = performance.eventLoopUtilization()
  let mostWaiting = 0
  let samples = 0
  let samplesWaiting = 0

  const sample = () => {
    if (!sources.pool) return
    const waiting = sources.pool.waitingCount
    mostWaiting = Math.max(mostWaiting, waiting)
    samples++
    if (waiting > 0) samplesWaiting++
  }

  const loopPart = () => {
    const busy = performance.eventLoopUtilization(utilisedSince).utilization
    utilisedSince = performance.eventLoopUtilization()
    const ms = (ns: number) => count(Math.round(ns / 1e6))
    const part = `loop ${Math.round(busy * 100)}% busy, delay p99 ${ms(delay.percentile(99))} ms, max ${ms(delay.max)} ms`
    delay.reset()
    return part
  }

  const poolPart = (pool: PoolCounts) => {
    sample()
    const part = `db pool ${count(pool.totalCount)} open, ${count(pool.idleCount)} idle, up to ${count(mostWaiting)} waiting (in ${Math.round((samplesWaiting / samples) * 100)}% of seconds)`
    mostWaiting = samples = samplesWaiting = 0
    return part
  }

  return {
    sample,
    read: () =>
      [loopPart(), sources.pool && poolPart(sources.pool), `${count(sources.sockets())} sockets`]
        .filter(Boolean)
        .join('; '),
  }
}

/** Logs `memoryLine()` and what `loadMeter` measured every `everyMs`; 0 logs nothing. */
export function startMemoryLog(everyMs: number, sources: LoadSources): void {
  if (everyMs <= 0) return
  const load = loadMeter(sources)
  if (sources.pool) setInterval(load.sample, POOL_SAMPLE_MS).unref()
  setInterval(() => console.log(`${memoryLine()}; ${load.read()}`), everyMs).unref()
}
