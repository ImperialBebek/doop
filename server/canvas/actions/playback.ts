import { sharedEnd, sharedStart } from '../../../shared/commonEnds.ts'
import { isAbandoned } from '../../../shared/frameCommands.ts'
import { healPartialHtml } from '../../../shared/partialHtml.ts'
import type { AbandonedStream } from '../../../shared/writeRefusal.ts'
import { swallow } from '../../db/writes/lifecycle.ts'
import { afterCommit, inTransaction, unattended } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import type { StreamRecord, StreamStore } from '../../../shared/streamCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, edit, setKey, dropKey } from './effects.ts'
import { endAutoTask } from './tasks.ts'

/* Replace stream records as a unit so the journal can restore the previous record on rollback. */
type StreamState = StreamRecord<Actor>

const streams = new Map<string, StreamState>()

export const memoryStreams: StreamStore<Actor> = {
  stream: (frameId) => streams.get(frameId),
  keepStream: (frameId, record) => setKey(streams, frameId, record),
  dropStream: (frameId) => dropKey(streams, frameId),
}

export function streamState(frameId: string): StreamRecord | undefined {
  return streams.get(frameId)
}

/** Actor dry runs can check which streams are open without copying each original document. */
export function openStreams(canvasId: string): ({ frameId: string } & Omit<StreamRecord, 'base'>)[] {
  return [...streams]
    .filter(([frameId]) => store.getFrame(frameId)?.canvasId === canvasId)
    .map(([frameId, { base: _base, ...stream }]) => ({ frameId, ...stream }))
}

interface RevealState {
  /** Do not reveal an uncommitted write. */
  held?: boolean
  actor: Actor
  shown: number
  deadline: number
}

const reveals = new Map<string, RevealState>()

const TICK_MS = 80
const REVEAL_MIN_MS = 2500
const REVEAL_MAX_MS = 5000
const REVEAL_CHARS_PER_MS = 8

function revealDuration(chars: number): number {
  return Math.min(REVEAL_MAX_MS, Math.max(REVEAL_MIN_MS, chars / REVEAL_CHARS_PER_MS))
}

export { healPartialHtml }

function revealedHtml(frame: Frame, shown: number): string {
  return shown >= frame.html.length ? frame.html : healPartialHtml(frame.html.slice(0, shown))
}

/** A metadata update must not flash the finished design during playback or expose a partial script mid-stream. */
export function frameForViewers(frame: Frame): Frame {
  const playing = reveals.get(frame.id)
  if (playing) return { ...frame, html: revealedHtml(frame, playing.shown) }
  return streams.has(frame.id) ? { ...frame, html: healPartialHtml(frame.html) } : frame
}

/** Count the unchanged suffix too, so a small edit near the start still looks like a tweak. */
export function sharedSpan(a: string, b: string): { prefix: number; shared: number } {
  const prefix = sharedStart(a, b)
  const suffix = sharedEnd(a, b, Math.min(a.length, b.length) - prefix)
  return { prefix, shared: prefix + suffix }
}

export function startReveal(frame: Frame, actor: Actor, shown: number) {
  const reveal: RevealState = {
    held: inTransaction(),
    actor,
    shown,
    deadline: Date.now() + revealDuration(frame.html.length - shown),
  }
  setKey(reveals, frame.id, reveal)
  afterCommit(() => {
    reveal.held = false
  })
  broadcast(frame.canvasId, { type: 'frame:streaming', frameId: frame.id, active: true, actor })
}

export function finishReveal(frameId: string) {
  const r = reveals.get(frameId)
  if (!r) return
  dropKey(reveals, frameId)
  const canvasId = store.getFrame(frameId)?.canvasId
  if (!canvasId) return
  broadcast(canvasId, { type: 'frame:streaming', frameId, active: false, actor: r.actor })
  /* part of the write that ends the playback; on a tick, an operation nobody waits for */
  if (inTransaction()) endAutoTask(canvasId, r.actor)
  else
    swallow(
      unattended(async () => endAutoTask(canvasId, r.actor)),
      'playback.end',
    )
}

let playbackTimer: NodeJS.Timeout | undefined

/** Start reveals and idle stream checks once the server has wired its write entry. */
export function startFramePlayback(): void {
  playbackTimer ??= setInterval(tickFrames, TICK_MS).unref()
}

function tickFrames() {
  const now = Date.now()
  for (const [frameId, r] of reveals) {
    if (r.held) continue
    const frame = store.getFrame(frameId)
    if (!frame) {
      reveals.delete(frameId)
      continue
    }
    /* its page left memory mid-playback: whoever reads it next gets it whole */
    if (!htmlLoaded(frame)) {
      finishReveal(frameId)
      continue
    }
    const total = frame.html.length
    const remaining = total - r.shown

    if (remaining <= 0) {
      broadcast(frame.canvasId, { type: 'frame:updated', frame, actor: r.actor })
      finishReveal(frameId)
      continue
    }

    /* Recalculate the step after a late tick to keep aiming for the same deadline. */
    const ticksLeft = Math.max(1, Math.ceil((r.deadline - now) / TICK_MS))
    r.shown = Math.min(total, r.shown + Math.ceil(remaining / ticksLeft))
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: { ...frame, html: revealedHtml(frame, r.shown) },
      actor: r.actor,
    })
  }
  settleIdle(now)
}

/* Idle settlement must go through the canvas write path, wired at startup. */
let idleSettler: ((now: number) => void) | undefined
let unwiredSaid = false

function settleIdle(now: number) {
  if (idleSettler) return idleSettler(now)
  if (unwiredSaid || !idleStreams(now).length) return
  unwiredSaid = true
  console.error('[streams] idle streams cannot settle: wireCanvasWrites() was not called in this process')
}

export function settleIdleStreamsWith(settle: (now: number) => void) {
  idleSettler = settle
}

export type IdleStream = AbandonedStream & {
  /** undefined for a frame that is gone, whose stream settling only closes */
  canvasId: string | undefined
}

export function idleStreams(now = Date.now()): IdleStream[] {
  return [...streams]
    .filter(([, s]) => isAbandoned(s, now))
    .map(([frameId, s]) => ({ frameId, canvasId: store.getFrame(frameId)?.canvasId, lastActivity: s.lastActivity }))
}

/** A reveal plays back an existing design. Only an open stream is still receiving chunks. */
export function isFrameMidStream(frameId: string): boolean {
  return streams.has(frameId)
}

export function isFrameStreaming(frameId: string): boolean {
  return streams.has(frameId) || reveals.has(frameId)
}

/** Whether any frame on the canvas has a stream or playback open, which
 *  keeps the canvas's frame HTML in memory (store.evictIdle). */
export function isCanvasStreaming(canvasId: string): boolean {
  for (const frameId of [...streams.keys(), ...reveals.keys()]) {
    if (store.getFrame(frameId)?.canvasId === canvasId) return true
  }
  return false
}

/** Keep an active reveal in sync when a frame edit or token rename changes its source. */
export function rewindReveal(frame: Frame, prefix: () => number, actor?: Actor): boolean {
  const open = reveals.get(frame.id)
  if (!open) return false
  edit(open)
  if (actor) open.actor = actor
  open.shown = Math.min(open.shown, prefix())
  open.deadline = Date.now() + revealDuration(frame.html.length - open.shown)
  return true
}
