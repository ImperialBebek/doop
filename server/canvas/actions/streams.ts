import { healPartialHtml } from '../../../shared/partialHtml.ts'
import type { JobOutput } from '../frames/frameChange/jobs.ts'
import type { StreamStep } from '../frames/frameChange/streamFrame.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { env } from '../../env.ts'
import * as propagation from '../frames/propagation.ts'
import { afterCommit, atomic } from '../../db/writes/journal.ts'
import { prepareChunk } from '../components/components.ts'
import { store } from '../store.ts'
import { warmHostedIcons, withHostedIcons } from '../../assets/iconProxy.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { isActorCanvas } from '../actor/actorFrames.ts'
import { authorOf } from '../frames/contentVersion.ts'
import {
  chunkWrite,
  type CarriedStream,
  isIdleStream,
  settlingWrite,
  streamClosing,
  type StreamHost,
} from '../../../shared/streamCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, logActivity } from './effects.ts'
import { priorStateWithout, priorState, noteHtmlChange } from './versions.ts'
import { endAutoTask, recordFrameWork } from './tasks.ts'
import { type StreamState, memoryStreams, finishReveal } from './playback.ts'
import { prepareWrite, announceAdopted, recordPrepared } from './components.ts'
import { propagateFromFrameWrite } from './propagation.ts'

/** One step of a stream worked out elsewhere, by a worker (`commitStreamStep`) or, on an actor canvas, by its actor
 *  (canvas-actors: whose `streams` row is the stream's state, and which committed it), filed as `appendFrameHtml`,
 *  `settleStream` and `closeStream` file their own: design history by burst (the opening
 *  chunk files what it replaced), the room shown each chunk healed, the "designing" badge,
 *  task and activity lines, and the server's copy of the stream (`streams`, what the idle
 *  clock and `isFrameStreaming` read) kept as the step left it. `html`: the frame's new
 *  document, when the step wrote it; `shown`: as the room is sent it, where that is known. */
export function adoptStreamWrite(
  frameId: string,
  step: {
    kind: 'chunk' | 'settle' | 'close'
    actor: Actor
    html?: string
    shown?: string
    patch: Parameters<typeof store.updateFrame>[1]
    /** the version an actor committed the write under; left out where it is still to be stored */
    updatedAt?: number
    started: boolean
    done: boolean
    /** the stream as the step left it; null once closed */
    stream: (CarriedStream & { actor: Actor }) | null
  },
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) {
    memoryStreams.dropStream(frameId)
    return undefined
  }
  const loaded = htmlLoaded(before)
  const prior = loaded ? priorState(before) : priorStateWithout(before)
  const writes = step.html !== undefined || Object.keys(step.patch).length > 0
  const patch = { ...step.patch, ...(step.html !== undefined ? { html: step.html } : {}) }
  const adopted = step.updatedAt === undefined ? undefined : { updatedAt: step.updatedAt }
  const author = authorOf(step.actor)
  const frame = writes ? store.updateFrame(frameId, patch, step.actor.name, { adopted, author })! : before
  /* the server's copy of the stream: a closing step finds it to close (`finishStream`) */
  const open = memoryStreams.stream(frameId)
  if (step.stream) memoryStreams.keepStream(frameId, { ...step.stream, base: step.stream.base ?? '' })
  else if (!open && (step.done || step.kind !== 'chunk'))
    memoryStreams.keepStream(frameId, {
      actor: step.actor,
      escaped: false,
      lastActivity: Date.now(),
      base: '',
      tail: '',
      issues: [],
      renames: [],
    })
  if (step.kind === 'chunk') {
    if (step.html !== undefined) noteHtmlChange(prior, step.actor, step.started ? 'replace' : 'continue')
    if (step.started) {
      finishReveal(frameId)
      broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: true, actor: step.actor })
      logActivity(frame.canvasId, step.actor, `is designing “${frame.name}” live…`, frameId)
    }
    recordFrameWork(frame, step.actor, step.started ? 'Designing' : undefined)
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: step.done || !htmlLoaded(frame) ? frame : { ...frame, html: step.shown ?? healPartialHtml(frame.html) },
      actor: step.actor,
    })
    if (step.done) finishStream(frameId, true, { closed: true })
    return frame
  }
  const holder = memoryStreams.stream(frameId)?.actor ?? step.actor
  if (step.html !== undefined) {
    /* the settling pass joins the stream's burst; a close files nothing */
    if (step.kind === 'settle') noteHtmlChange(prior, holder, 'continue')
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: htmlLoaded(frame) ? { ...frame, html: step.shown ?? healPartialHtml(frame.html) } : frame,
      actor: holder,
    })
  }
  finishStream(frameId, false, { closed: true })
  return frame
}

/** A step of a stream into a large frame as a worker took it (server/canvas/frames/frameChange/streamFrame.ts), put in the store. */
export const commitStreamStep = atomic(function commitStreamStep(
  frameId: string,
  step: StreamStep,
  { html, shown, started, adopted, stream, whole, icons, saved }: TakenStep,
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const { canvasId } = before
  const { kind, actor } = step
  const base = started ? before.html : memoryStreams.stream(frameId)?.base
  for (const def of saved) store.saveComponent(canvasId, def)
  if (icons) warmHostedIcons(icons)
  if (whole) recordPrepared(canvasId, frameId, actor.name, whole)
  announceAdopted(canvasId, adopted, actor, true)
  const done = kind === 'chunk' && step.done === true
  const left = stream ? { ...stream, base } : null
  const frame = adoptStreamWrite(frameId, {
    kind,
    actor,
    html,
    /* the worker leaves it out where it is the document itself */
    shown: shown ?? html,
    patch: {},
    started,
    done,
    stream: left,
  })
  if (whole?.changed.length) propagateFromFrameWrite(canvasId, whole.changed, actor, frameId)
  return frame
})

type TakenStep = Extract<NonNullable<JobOutput<'streamFrame'>['taken']>, { ok: true }>

/** A canvas's streams with the write pipeline as the server runs it (shared/streamCommands.ts):
 *  library adoption, the work budget, and what the room hears of a main that moved. */
function streamHost(canvasId: string): StreamHost<Actor> {
  const canvas = () => store.getCanvas(canvasId)
  return {
    ...memoryStreams,
    leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
    components: () => canvas()?.components ?? [],
    supplies: () => {
      const held = canvas()
      return held ? canvasSupplies(held) : { tokens: [], themes: [], fonts: [] }
    },
    prepareChunk: (piece, soFar, by) => {
      const held = canvas()
      return held ? prepareChunk(held, piece, soFar, by) : { html: piece, issues: [], adopted: [] }
    },
    prepareWhole: (frameId, html, prior, by, carried, options) =>
      prepareWrite(canvasId, frameId, html, prior, by, carried, options),
  }
}

/** `closed`: the write before it closed the stream too (its renames, its fonts), as an actor canvas's actor does in
 *  its own write, so only the server's copy of the stream is left to go. */
export function finishStream(frameId: string, logDone: boolean, { closed = false } = {}) {
  const s = memoryStreams.stream(frameId)
  if (!s) return
  /* background work that waited for this stream (a detach-all) takes its turn now */
  afterCommit(() => propagation.resumeFrame(frameId))
  const current = store.getFrame(frameId)
  if (!current) return memoryStreams.dropStream(frameId)
  if (closed || isActorCanvas(current.canvasId)) {
    memoryStreams.dropStream(frameId)
    broadcast(current.canvasId, { type: 'frame:streaming', frameId, active: false, actor: s.actor })
    if (logDone) logActivity(current.canvasId, s.actor, `finished designing “${current.name}”`, frameId)
    endAutoTask(current.canvasId, s.actor)
    return
  }
  /* a stream that ends without its done chunk (the agent went idle, or a
     replace cut it off) still gets the renames it waited for and the faces of
     the library fonts it uses; a finished one already has them, and this is
     then a no-op */
  const html = streamClosing(streamHost(current.canvasId), frameId, current.html)?.html
  const author = authorOf(s.actor)
  const frame = html !== undefined ? store.updateFrame(frameId, { html }, s.actor.name, { author })! : current
  /* the store keeps what arrived; viewers get it healed, like every chunk,
     so a script cut off mid-way never runs in their frames */
  if (html !== undefined)
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: { ...frame, html: healPartialHtml(frame.html) },
      actor: s.actor,
    })
  broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: false, actor: s.actor })
  if (logDone) logActivity(frame.canvasId, s.actor, `finished designing “${frame.name}”`, frameId)
  endAutoTask(frame.canvasId, s.actor)
}

/** Settle an idle stream: its frame's whole-document pass (a component change skipped while
 *  it streamed, the stylesheets, a main written in it) and its close, as one piece of work,
 *  so a refusal part of the way leaves the frame, its components and the room as they were.
 *  Only the stream that was found idle: one that has received a chunk since, or been begun
 *  again, is left open (false). */
export function settleStream(frameId: string, lastActivity: number): boolean {
  const s = memoryStreams.stream(frameId)
  if (!isIdleStream(s, lastActivity)) return false
  settleIdleStream(frameId, s)
  return true
}

/** Close a stream without settling it: what a stream whose settling was refused gets, so it
 *  does not stay open. The frame's next write settles it. Only the stream that was found idle,
 *  as `settleStream`. */
export function closeStream(frameId: string, lastActivity: number): boolean {
  if (!isIdleStream(memoryStreams.stream(frameId), lastActivity)) return false
  finishStream(frameId, false)
  return true
}

/** The settling pass of a stream nobody closed, and its close: one operation, so a refusal
 *  part of the way leaves the frame, its components and the room as they were. */
function settleIdleStream(frameId: string, s: StreamState) {
  const before = store.getFrame(frameId)
  const prepared = before && settlingWrite(streamHost(before.canvasId), before.id, before.html, s.actor.name)
  if (before && prepared?.html !== undefined) {
    const prior = priorState(before)
    const author = authorOf(s.actor)
    const frame = store.updateFrame(frameId, { html: prepared.html }, s.actor.name, { author })!
    noteHtmlChange(prior, s.actor, 'continue')
    /* viewers get it healed, like every chunk, so a script cut off mid-way never runs */
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: { ...frame, html: healPartialHtml(frame.html) },
      actor: s.actor,
    })
  }
  finishStream(frameId, false)
  if (before && prepared?.changed.length) propagateFromFrameWrite(before.canvasId, prepared.changed, s.actor, frameId)
}

export function appendFrameHtml(
  frameId: string,
  chunk: string,
  actor: Actor,
  opts: { start?: boolean; done?: boolean } = {},
): Frame | undefined {
  try {
    return appendChunk(frameId, chunk, actor, opts)
  } catch (error) {
    chunkComesAgain(frameId, error)
    throw error
  }
}

/** A chunk refused for a <doop-use> it leaves open, or for a canvas too busy to take it: the stream stays open for it
 *  to come again, and that counts as the agent at work, so the idle sweep does not settle the stream meanwhile. Set
 *  past the chunk's undo, and not journaled, so the refusal's undo keeps it. */
export function chunkComesAgain(frameId: string, error: unknown) {
  if (!(error instanceof WriteRefusedError || error instanceof RetryLaterError)) return
  const stream = memoryStreams.stream(frameId)
  if (stream) stream.lastActivity = Date.now()
}

const appendChunk = atomic(function appendChunk(
  frameId: string,
  chunk: string,
  actor: Actor,
  opts: { start?: boolean; done?: boolean },
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined

  /* the chunk's own pass can take up a library component, and the last chunk's whole-frame
     pass can still be refused (the work budget): the write boundary undoes it then. The
     stream is kept as this chunk leaves it (shared/streamCommands.ts) */
  const write = chunkWrite(
    streamHost(before.canvasId),
    frameId,
    before.html,
    chunk,
    actor,
    { ...opts, refuseUnclosed: actor.kind === 'agent' },
    Date.now(),
  )
  const prior = priorState(before)
  const frame = store.updateFrame(frameId, { html: write.html }, actor.name, { author: authorOf(actor) })!
  /* the opening chunk replaces the design; every later one extends this burst */
  noteHtmlChange(prior, actor, write.starting ? 'replace' : 'continue')
  announceAdopted(before.canvasId, write.adopted, actor, true)

  if (write.starting) {
    finishReveal(frameId) /* a live stream overrides any one-shot playback in flight */
    broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: true, actor })
    logActivity(frame.canvasId, actor, `is designing “${frame.name}” live…`, frameId)
  }
  recordFrameWork(frame, actor, write.starting ? 'Designing' : undefined)

  /* the chunk renders the moment it arrives — viewers see the agent's real progress */
  broadcast(frame.canvasId, {
    type: 'frame:updated',
    /* hotlinks too: a stream's top may not have settled yet, and a pending rename skips the faces */
    frame: opts.done ? frame : { ...frame, html: withHostedIcons(healPartialHtml(frame.html)) },
    actor,
  })
  if (opts.done) {
    warmHostedIcons(frame.html)
    finishStream(frameId, true)
    if (write.changed.length) propagateFromFrameWrite(frame.canvasId, write.changed, actor, frameId)
  }

  return frame
})
