import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8'

/**
 * Notices the heap climbing fast and says what was running when it did. The `[memory]` line
 * samples every five minutes and the platform's graph every 30 s, while the bursts seen in
 * production rise by gigabytes in seconds and are gone within two minutes: neither says what
 * caused one.
 *
 * Fed one reading per heartbeat of the stall watchdog (server/ops/stallWatchdog.ts), it keeps the
 * lowest heap of the last `windowMs`. Once the heap is `thresholdBytes` above that low, it logs
 * one `[heap-jump]` line: the rise, which part of the heap grew (a few huge strings or arrays
 * land in the large-object space, many small objects in the old space; Buffers are outside the
 * heap and show as external) and the operations in flight. When the heap is back under half the
 * threshold above that low, it logs one line with the peak and how long the jump lasted, and
 * watches for the next. A heap that stays above that for a whole window has settled higher: one
 * line says so, and the next jump is measured from there.
 *
 * A reading is two calls that copy counters V8 keeps (a few microseconds, whatever the heap's
 * size); no heap snapshot, which would freeze a large heap for far longer than any jump.
 */

const MB = 2 ** 20
/** how many in-flight operations a line names; the rest are counted */
const MAX_NAMED = 16

export interface HeapReading {
  at: number
  used: number
  largeObjects: number
  oldSpace: number
  newSpace: number
  /** Buffers and other memory V8 is told about but does not hold in its heap */
  external: number
}

export interface InFlight {
  label: string
  startedAt: number
}

export interface HeapJumpOptions {
  thresholdBytes: number
  windowMs: number
  inFlight: () => InFlight[]
  log: (line: string) => void
}

export function readHeap(at: number): HeapReading {
  const reading: HeapReading = {
    at,
    used: 0,
    largeObjects: 0,
    oldSpace: 0,
    newSpace: 0,
    external: getHeapStatistics().external_memory,
  }
  for (const space of getHeapSpaceStatistics()) {
    reading.used += space.space_used_size
    if (space.space_name.includes('large_object')) reading.largeObjects += space.space_used_size
    else if (space.space_name === 'old_space') reading.oldSpace += space.space_used_size
    else if (space.space_name === 'new_space') reading.newSpace += space.space_used_size
  }
  return reading
}

const mb = (bytes: number) => Math.round(bytes / MB).toLocaleString('en-US')
const signedMb = (bytes: number) => `${bytes < 0 ? '-' : '+'}${mb(Math.abs(bytes))} MB`
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`

function describeInFlight(operations: InFlight[], now: number): string {
  if (!operations.length) return 'no operation in flight'
  const newestFirst = [...operations].sort((a, b) => b.startedAt - a.startedAt)
  const named = newestFirst.slice(0, MAX_NAMED).map((entry) => `${entry.label} (${now - entry.startedAt} ms)`)
  const more = newestFirst.length - named.length
  return `in flight, newest first: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
}

function jumpLine(from: HeapReading, now: HeapReading, inFlight: InFlight[]): string {
  const grown = [
    `large objects ${signedMb(now.largeObjects - from.largeObjects)}`,
    `old space ${signedMb(now.oldSpace - from.oldSpace)}`,
    `new space ${signedMb(now.newSpace - from.newSpace)}`,
    `external ${signedMb(now.external - from.external)}`,
  ]
  return `[heap-jump] heap ${mb(now.used)} MB, up ${mb(now.used - from.used)} MB in ${seconds(now.at - from.at)} from ${mb(from.used)} MB; grown: ${grown.join(', ')}; ${describeInFlight(inFlight, now.at)}`
}

/** Returns the function to call with each reading. */
export function heapJumpLog({ thresholdBytes, windowMs, inFlight, log }: HeapJumpOptions) {
  /* the readings that could still be the window's low: oldest first, each lower than the next,
     so the first is the low and each reading costs O(1) on average */
  const lows: HeapReading[] = []
  let jump: { from: HeapReading; peak: number } | undefined

  return (reading: HeapReading) => {
    while (lows.length && lows.at(-1)!.used >= reading.used) lows.pop()
    lows.push(reading)
    while (lows[0]!.at < reading.at - windowMs) lows.shift()

    const low = lows[0]!
    if (jump) {
      jump.peak = Math.max(jump.peak, reading.used)
      const since = seconds(reading.at - jump.from.at)
      const settled = jump.from.used + thresholdBytes / 2
      if (reading.used < settled) {
        log(`[heap-jump] back to ${mb(reading.used)} MB, ${since} after the rise began; peak ${mb(jump.peak)} MB`)
        jump = undefined
      } else if (low.used >= settled) {
        /* not back down for a whole window: memory that stays, and the level the next jump is measured from */
        log(
          `[heap-jump] stayed up: heap ${mb(reading.used)} MB ${since} after the rise began, no lower than ${mb(low.used)} MB for the last ${seconds(windowMs)}; peak ${mb(jump.peak)} MB`,
        )
        jump = undefined
      }
      return
    }
    if (reading.used - low.used < thresholdBytes) return
    jump = { from: low, peak: reading.used }
    log(jumpLine(low, reading, inFlight()))
  }
}
