import { monitorEventLoopDelay } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { env } from '../env.ts'
import { watchGcPauses } from './gcPauses.ts'
import { heapJumpLog, readHeap } from './heapJumps.ts'
import { onOperation, type Operation } from '../canvas/workBudget.ts'

/**
 * A stalled event loop cannot report its own hang or finish logging an operation.
 * Publish a heartbeat and operation labels in shared memory so a separate worker
 * can diagnose a stall and, if configured, kill the process for a supervisor to restart.
 *
 * A hard kill bypasses shutdown. The blocked thread cannot flush debounced frame
 * writes, so pending edits can be lost.
 */

const SLOTS = 64
const LABEL_BYTES = 192
const FLAG_EXIT = 0
const FLAG_LOGGED = 1
const FLAG_OVERFLOW = 2
const FLAG_COUNT = 4
const HEARTBEAT_MS = 500
/* For longer operations the reported delay covers only the retained samples. */
const DELAY_SAMPLES = 1200
const HEAP_JUMP_WINDOW_MS = 60_000

const layout = {
  beat: 0,
  flags: 8,
  flagCount: FLAG_COUNT,
  flagExit: FLAG_EXIT,
  flagLogged: FLAG_LOGGED,
  flagOverflow: FLAG_OVERFLOW,
  starts: 8 + FLAG_COUNT * 4,
  slots: SLOTS,
  lengths: 8 + FLAG_COUNT * 4 + SLOTS * 8,
  labels: 8 + FLAG_COUNT * 4 + SLOTS * 8 + SLOTS * 4,
  labelBytes: LABEL_BYTES,
}

export interface StallWatchdogOptions {
  logMs?: number
  exitMs?: number
  slowMs?: number
  /** Minimum rise above the recent low in MiB. Zero disables heap monitoring. */
  heapJumpMb?: number
  /** Ask the inspector for the main thread’s stack during a stall. */
  stack?: boolean
  /** Minimum GC pause to log in milliseconds. Zero disables logging. */
  gcPauseMs?: number
  checkMs?: number
  /** Defaults to stderr. */
  logFile?: string
  /** Tests use `flag` to observe the exit decision without killing the process. */
  exit?: 'kill' | 'flag'
}

export interface StallWatchdog {
  stop(): Promise<void>
  /** the watcher decided to end the process (only observable with exit: 'flag') */
  exitRequested(): boolean
  /** how many stalls the watcher has logged */
  stallsLogged(): number
}

let running: StallWatchdog | undefined

interface Registry {
  slotOf: Map<number, number>
  free: number[]
  starts: BigInt64Array
  lengths: Int32Array
  labels: Uint8Array
  flags: Int32Array
}

const encoder = new TextEncoder()

function labelOf(operation: Operation): string {
  return `${operation.name}${operation.canvasId ? ` canvas=${operation.canvasId}` : ''}`
}

function writeLabel(registry: Registry, slot: number, operation: Operation) {
  const bytes = encoder.encode(labelOf(operation)).subarray(0, LABEL_BYTES)
  registry.labels.set(bytes, slot * LABEL_BYTES)
  Atomics.store(registry.lengths, slot, bytes.length)
}

function begin(registry: Registry, operation: Operation) {
  const slot = registry.free.pop()
  if (slot === undefined) {
    /* more in flight than there are slots: counted, so the watcher can say "and N more" */
    Atomics.add(registry.flags, FLAG_OVERFLOW, 1)
    return
  }
  registry.slotOf.set(operation.id, slot)
  /* the label first: a slot with a start time is one the watcher may read */
  writeLabel(registry, slot, operation)
  Atomics.store(registry.starts, slot, BigInt(operation.startedAt))
}

function end(registry: Registry, operation: Operation) {
  const slot = registry.slotOf.get(operation.id)
  if (slot === undefined) {
    if (Atomics.load(registry.flags, FLAG_OVERFLOW) > 0) Atomics.sub(registry.flags, FLAG_OVERFLOW, 1)
    return
  }
  Atomics.store(registry.starts, slot, 0n)
  registry.slotOf.delete(operation.id)
  registry.free.push(slot)
}

/** Start the watchdog (once per process: a second call returns the one running). */
export function startStallWatchdog(options: StallWatchdogOptions = {}): StallWatchdog {
  if (running) return running
  const logMs = options.logMs ?? env.STALL_LOG_MS
  const exitMs = options.exitMs ?? env.STALL_EXIT_MS
  const slowMs = options.slowMs ?? env.SLOW_OP_LOG_MS
  const heapJumpMb = options.heapJumpMb ?? env.HEAP_JUMP_LOG_MB
  const buffer = new SharedArrayBuffer(layout.labels + SLOTS * LABEL_BYTES)
  const beat = new BigInt64Array(buffer, layout.beat, 1)
  const registry: Registry = {
    slotOf: new Map(),
    free: Array.from({ length: SLOTS }, (_, index) => SLOTS - 1 - index),
    starts: new BigInt64Array(buffer, layout.starts, SLOTS),
    lengths: new Int32Array(buffer, layout.lengths, SLOTS),
    labels: new Uint8Array(buffer, layout.labels, SLOTS * LABEL_BYTES),
    flags: new Int32Array(buffer, layout.flags, FLAG_COUNT),
  }

  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  /* the worst delay per heartbeat, so an operation can be told what the loop did while it ran */
  const samples: { at: number; maxMs: number }[] = []
  const sample = () => {
    samples.push({ at: Date.now(), maxMs: delay.max / 1e6 })
    if (samples.length > DELAY_SAMPLES) samples.shift()
    delay.reset()
  }
  const worstDelaySince = (startedAt: number) =>
    samples.reduce((worst, entry) => (entry.at >= startedAt ? Math.max(worst, entry.maxMs) : worst), delay.max / 1e6)

  let stopped = false
  /* Heap reports can include operations that overflow the worker's fixed slots. */
  const open = new Map<number, Operation>()
  let heapJump =
    heapJumpMb > 0
      ? heapJumpLog({
          thresholdBytes: heapJumpMb * 2 ** 20,
          windowMs: HEAP_JUMP_WINDOW_MS,
          inFlight: () =>
            Array.from(open.values(), (operation) => ({ label: labelOf(operation), startedAt: operation.startedAt })),
          log: (line) => console.log(line),
        })
      : undefined
  const sampleHeap = () => {
    if (!heapJump) return
    try {
      heapJump(readHeap(Date.now()))
    } catch (error) {
      /* a line that is only there to explain memory must never take the process down */
      heapJump = undefined
      console.error('[heap-jump] stopped watching the heap', error)
    }
  }
  const stopListening = onOperation({
    begin: (operation) => {
      open.set(operation.id, operation)
      begin(registry, operation)
    },
    changed: (operation) => {
      const slot = registry.slotOf.get(operation.id)
      if (slot !== undefined) writeLabel(registry, slot, operation)
    },
    end: (operation) => {
      open.delete(operation.id)
      end(registry, operation)
      const took = Date.now() - operation.startedAt
      if (stopped || !slowMs || took < slowMs || operation.quiet) return
      /* Let the delay monitor's timer record the stall before reporting operations that just unblocked. */
      setTimeout(() => {
        if (stopped) return
        console.log(
          `[slow-op] ${labelOf(operation)} took ${took} ms (${Math.round(operation.parsedBytes / 1024)} KB parsed in ${Math.round(operation.parseMs)} ms; worst event-loop delay meanwhile ${Math.round(worstDelaySince(operation.startedAt))} ms)`,
        )
      }, 0)
    },
  })

  const gcPauseMs = options.gcPauseMs ?? env.GC_PAUSE_LOG_MS
  const stopGcWatch = gcPauseMs > 0 ? watchGcPauses({ minMs: gcPauseMs, log: (line) => console.log(line) }) : undefined

  Atomics.store(beat, 0, BigInt(Date.now()))
  /* Short thresholds need faster heartbeats to avoid reporting normal gaps as stalls. */
  const shortest = Math.min(...[logMs, exitMs].filter((ms) => ms > 0), HEARTBEAT_MS * 4)
  const heartbeat = setInterval(
    () => {
      Atomics.store(beat, 0, BigInt(Date.now()))
      sample()
      sampleHeap()
    },
    Math.max(10, Math.min(HEARTBEAT_MS, Math.floor(shortest / 4))),
  )
  heartbeat.unref()

  const watching = logMs > 0 || exitMs > 0
  const worker = watching
    ? new Worker(new URL('./stallWatcher.mjs', import.meta.url), {
        workerData: {
          buffer,
          layout,
          /* with only an exit threshold, the line still comes first */
          logMs: logMs > 0 ? logMs : exitMs,
          exitMs,
          checkMs: options.checkMs ?? Math.max(20, Math.min(250, Math.floor(shortest / 4))),
          logFile: options.logFile,
          exitMode: options.exit ?? 'kill',
          stack: options.stack ?? env.STALL_STACK,
          pid: process.pid,
        },
      })
    : undefined
  worker?.unref()
  worker?.on('error', (error) => console.error('[stall] the watcher thread failed', error))

  running = {
    async stop() {
      stopped = true
      running = undefined
      clearInterval(heartbeat)
      delay.disable()
      stopListening()
      stopGcWatch?.()
      await worker?.terminate()
    },
    exitRequested: () => Atomics.load(registry.flags, FLAG_EXIT) === 1,
    stallsLogged: () => Atomics.load(registry.flags, FLAG_LOGGED),
  }
  return running
}
