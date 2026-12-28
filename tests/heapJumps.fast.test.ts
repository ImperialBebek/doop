import { describe, expect, it } from 'vitest'
import { heapJumpLog, readHeap, type HeapReading, type InFlight } from '../server/ops/heapJumps.ts'

const MB = 2 ** 20

/** A reading `seconds` in, of `usedMb` held as `largeMb` in the large-object space and the rest in the old space. */
function reading(seconds: number, usedMb: number, largeMb = 0, externalMb = 0): HeapReading {
  return {
    at: seconds * 1000,
    used: usedMb * MB,
    largeObjects: largeMb * MB,
    oldSpace: (usedMb - largeMb) * MB,
    newSpace: 0,
    external: externalMb * MB,
  }
}

function tracker(inFlight: InFlight[] = []) {
  const lines: string[] = []
  const feed = heapJumpLog({
    thresholdBytes: 1024 * MB,
    windowMs: 60_000,
    inFlight: () => inFlight,
    log: (line) => lines.push(line),
  })
  return { lines, feed }
}

describe('heap jumps', () => {
  it('logs one line for a burst, with what grew and what was in flight, and one when it falls back', () => {
    const { lines, feed } = tracker([
      { label: 'GET /api/canvases/:id/library canvas=c1', startedAt: 2_000 },
      { label: 'mcp get_frame canvas=c1', startedAt: 9_000 },
    ])
    feed(reading(0, 2_240, 100))
    feed(reading(5, 2_600, 300))
    feed(reading(11, 5_420, 2_710, 20))
    feed(reading(12, 5_610, 2_800, 20))
    feed(reading(30, 4_000, 1_500))
    feed(reading(48, 2_310, 120))

    expect(lines).toEqual([
      '[heap-jump] heap 5,420 MB, up 3,180 MB in 11 s from 2,240 MB; grown: large objects +2,610 MB, old space +570 MB, new space +0 MB, external +20 MB; in flight, newest first: mcp get_frame canvas=c1 (2000 ms); GET /api/canvases/:id/library canvas=c1 (9000 ms)',
      '[heap-jump] back to 2,310 MB, 48 s after the rise began; peak 5,610 MB',
    ])
  })

  it('stays quiet through the ups and downs of garbage collection', () => {
    const { lines, feed } = tracker()
    for (let second = 0; second < 600; second++) feed(reading(second, 2_000 + ((second * 37) % 900)))
    expect(lines).toEqual([])
  })

  it('measures from the low of the last minute only, so a slow climb is not a jump', () => {
    const { lines, feed } = tracker()
    /* 2 GB to 4 GB over five minutes: never 1 GB above the minute before */
    for (let second = 0; second <= 300; second++) feed(reading(second, 2_000 + (second * 2_000) / 300))
    expect(lines).toEqual([])
  })

  it('watches for the next burst once one is over, and not before', () => {
    const { lines, feed } = tracker()
    feed(reading(0, 2_000))
    feed(reading(1, 3_200))
    /* down, but not under half the threshold above the low: still the same jump */
    feed(reading(2, 2_600))
    feed(reading(3, 3_300))
    feed(reading(4, 2_100))
    feed(reading(5, 3_300))
    expect(lines.map((line) => line.split(';')[0])).toEqual([
      '[heap-jump] heap 3,200 MB, up 1,200 MB in 1 s from 2,000 MB',
      '[heap-jump] back to 2,100 MB, 4 s after the rise began',
      '[heap-jump] heap 3,300 MB, up 1,300 MB in 5 s from 2,000 MB',
    ])
  })

  it('measures from a higher level once the heap has stayed up for a whole window', () => {
    const { lines, feed } = tracker()
    feed(reading(0, 2_000))
    feed(reading(1, 3_200))
    /* settles 600 MB up: never back under half the threshold above where it rose from */
    for (let second = 2; second < 180; second++) feed(reading(second, 2_600))
    feed(reading(180, 6_000))
    expect(lines.map((line) => line.split(';')[0])).toEqual([
      '[heap-jump] heap 3,200 MB, up 1,200 MB in 1 s from 2,000 MB',
      '[heap-jump] stayed up: heap 2,600 MB 61 s after the rise began, no lower than 2,600 MB for the last 60 s',
      '[heap-jump] heap 6,000 MB, up 3,400 MB in 1 s from 2,600 MB',
    ])
  })

  it('names the newest operations and counts the rest', () => {
    const inFlight = Array.from({ length: 20 }, (_, index) => ({ label: `op${index}`, startedAt: index }))
    const { lines, feed } = tracker(inFlight)
    feed(reading(0, 2_000))
    feed(reading(1, 3_100))
    expect(lines[0]).toContain('in flight, newest first: op19 (981 ms); op18 (982 ms)')
    expect(lines[0]).toContain('op4 (996 ms); and 4 more')
    expect(lines[0]).not.toContain('op3 ')
  })

  it('reads the heap from V8 as the sum of its spaces', () => {
    const heap = readHeap(42)
    expect(heap.at).toBe(42)
    expect(heap.used).toBeGreaterThanOrEqual(heap.oldSpace + heap.largeObjects + heap.newSpace)
    expect(heap.oldSpace).toBeGreaterThan(0)
    expect(heap.largeObjects).toBeGreaterThanOrEqual(0)
    expect(heap.external).toBeGreaterThanOrEqual(0)
  })
})
