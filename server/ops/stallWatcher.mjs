/* eslint-disable no-undef */
import { appendFileSync, writeSync } from 'node:fs'
import { Session } from 'node:inspector'
import { workerData } from 'node:worker_threads'

/**
 * The watching half of server/ops/stallWatchdog.ts, on its own thread: plain
 * JavaScript, so it loads the same under tsx, vitest and a built image. It
 * must never rely on the main thread, which is by definition not answering
 * when this has something to say. So: it reads shared memory only, writes its
 * lines with a synchronous write to the descriptor (a worker's console is
 * forwarded through the main thread and would sit there unprinted), and ends
 * the process with a signal the main thread cannot handle or delay.
 *
 * The operations in flight say who was waiting, not what the thread was
 * doing: fifty of them are open in a busy second. So a stall is also asked
 * for the main thread's JavaScript stack, through the inspector, which
 * interrupts running JavaScript without the event loop's help. A thread inside
 * native code or a collection answers when it is back in JavaScript, and the
 * line says how long that took.
 */

const { buffer, layout, logMs, exitMs, checkMs, logFile, exitMode, pid, stack } = workerData

const beat = new BigInt64Array(buffer, layout.beat, 1)
const flags = new Int32Array(buffer, layout.flags, layout.flagCount)
const starts = new BigInt64Array(buffer, layout.starts, layout.slots)
const lengths = new Int32Array(buffer, layout.lengths, layout.slots)
const labels = new Uint8Array(buffer, layout.labels, layout.slots * layout.labelBytes)
const decoder = new TextDecoder()

const MAX_NAMED = 16
const MAX_FRAMES = 24
/* a stack that came later than this was held back by native code or a collection */
const LATE_STACK_MS = 1000

function say(line) {
  const text = `${line}\n`
  if (logFile) appendFileSync(logFile, text)
  else writeSync(2, text)
}

/** The operations in flight, newest first: one of them is what the main thread is stuck in. */
function inFlight(now) {
  const found = []
  for (let slot = 0; slot < layout.slots; slot++) {
    const started = Atomics.load(starts, slot)
    if (started === 0n) continue
    const length = Math.min(Atomics.load(lengths, slot), layout.labelBytes)
    /* a copy: TextDecoder refuses a view on shared memory */
    const bytes = labels.slice(slot * layout.labelBytes, slot * layout.labelBytes + length)
    /* the slot was reused while it was being read: what was read is of neither operation */
    if (Atomics.load(starts, slot) !== started) continue
    found.push({ started: Number(started), label: decoder.decode(bytes) })
  }
  found.sort((a, b) => b.started - a.started)
  const named = found.slice(0, MAX_NAMED).map((entry) => `${entry.label} (${now - entry.started} ms)`)
  const more = found.length - named.length + Atomics.load(flags, layout.flagOverflow)
  if (!named.length) return 'no operation in flight'
  return `in flight, newest first: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
}

const here = `file://${process.cwd()}/`

/** `name (file:line)` per frame, innermost first, on one line. */
function framesOf(callFrames, urls) {
  const frames = callFrames.slice(0, MAX_FRAMES).map((frame) => {
    const url = (urls.get(frame.location.scriptId) ?? frame.url ?? '').replace(here, '')
    return `${frame.functionName || '(anonymous)'} (${url}:${frame.location.lineNumber + 1})`
  })
  const more = callFrames.length - frames.length
  return `${frames.join(' < ')}${more > 0 ? ` < and ${more} more` : ''}`
}

/* the session asking for the stack of the stall being reported, if one is */
let asking

/** Ask the main thread what it is running. The debugger is on for the length of one
 *  stall only: it is what makes the thread stop, and it resumes it at once. Should the
 *  resume ever be lost, the thread stays stopped and the exit threshold ends it. */
function askForStack() {
  if (asking) return
  let session
  try {
    session = new Session()
    session.connectToMainThread()
  } catch (error) {
    say(`[stall] could not ask for the main thread's stack: ${error?.message ?? error}`)
    return
  }
  const asked = Date.now()
  const urls = new Map()
  session.on('Debugger.scriptParsed', ({ params }) => urls.set(params.scriptId, params.url))
  session.on('Debugger.paused', ({ params }) => {
    session.post('Debugger.resume')
    /* a stall that ended before the thread stopped: this is whatever ran next, not the block */
    if (asking !== session) return
    const took = Date.now() - asked
    const late = took > LATE_STACK_MS ? ' (native code or a collection held it until then)' : ''
    say(
      `[stall] main thread stack, ${took} ms after it was asked for${late}, innermost first: ${framesOf(params.callFrames, urls)}`,
    )
    stopAsking()
  })
  asking = session
  session.post('Debugger.enable')
  session.post('Debugger.pause')
}

function stopAsking() {
  const session = asking
  if (!session) return
  asking = undefined
  /* off again: a pause not taken yet is dropped with it */
  session.post('Debugger.disable', () => session.disconnect())
}

let lastCheck = Date.now()
/* stalls are measured from here at the earliest: moved up when this thread itself was not
   scheduled (the machine slept, the container was frozen), which is not the main thread's doing */
let since = lastCheck
let reported = false
let blockedSince = 0

function check() {
  const now = Date.now()
  if (now - lastCheck > Math.max(1000, checkMs * 4)) since = now
  lastCheck = now
  const last = Math.max(Number(Atomics.load(beat, 0)), since)
  const stalled = now - last
  /* on its own: a log threshold set above it must not hold the exit back */
  const ending = exitMs > 0 && stalled > exitMs
  if (!ending && stalled <= logMs) {
    if (reported) say(`[stall] event loop answering again; it was blocked for about ${now - blockedSince} ms`)
    reported = false
    stopAsking()
    return
  }
  if (!reported) {
    reported = true
    blockedSince = last
    Atomics.add(flags, layout.flagLogged, 1)
    say(`[stall] event loop blocked for ${stalled} ms; ${inFlight(now)}`)
    if (stack) askForStack()
  }
  if (!ending) return
  say(
    `[stall] event loop blocked for ${stalled} ms, past STALL_EXIT_MS=${exitMs}: ending the process; ${inFlight(now)}`,
  )
  Atomics.store(flags, layout.flagExit, 1)
  if (exitMode !== 'kill') {
    clearInterval(timer)
    return
  }
  /* process.exit() in a worker only ends the worker, and a catchable signal waits for the
     blocked thread: SIGKILL is the one exit the main thread has no part in. The supervisor
     (Railway's restart policy ALWAYS) starts the service again. */
  process.kill(pid, 'SIGKILL')
}

const timer = setInterval(check, checkMs)
