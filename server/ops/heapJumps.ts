import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8'

/**
 * Short heap spikes can fall between monitoring samples. Read V8 counters on each
 * heartbeat so we can correlate a rise with active operations without pausing for
 * a heap snapshot.
 */

const MB = 2 ** 20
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

export function heapJumpLog({ thresholdBytes, windowMs, inFlight, log }: HeapJumpOptions) {
  /* A newer, lower reading outlives every higher reading it displaces. The oldest candidate is the minimum. */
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
      /* A separate recovery threshold prevents duplicate reports as usage fluctuates near the trigger. */
      const settled = jump.from.used + thresholdBytes / 2
      if (reading.used < settled) {
        log(`[heap-jump] back to ${mb(reading.used)} MB, ${since} after the rise began; peak ${mb(jump.peak)} MB`)
        jump = undefined
      } else if (low.used >= settled) {
        /* A full window above the recovery level establishes a new baseline. */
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
