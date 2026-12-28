import type { ActorFrame, FrameCommand, FramesEvent, FramesIndex, FramesRead } from '../../actors/actor'
import { healPartialHtml } from '../../shared/partialHtml'
import { framePageId, pageFrames } from '../../shared/pages'
import type { Frame } from '../../shared/types'
import { isOwnEdit, openActorSocket } from './actorFrames'
import { hasLocalEdit, onLocalEditSettled, resetLocalEdits } from './localEdits'
import { useStore, type State } from './store'

/**
 * canvas-actors, step 7a of .context/plans/actor-owns-writes.md: on a canvas its actor writes, a
 * browser reads frames' HTML from the actor itself, as it already sends its edits there
 * (src/lib/actorFrames.ts). The room (src/lib/ws.ts) still says which frames there are and
 * carries their fields, presence, comments, components and tokens; it sends no frame HTML to
 * this browser but a stream's (server/canvas/frames/roomFrames.ts).
 *
 * - A page is read when it is shown or waited on and its frames are not here (`readPage`):
 *   its frames' ids from the room's metadata, read in bounded answers (`remaining` asked again).
 *   A commit to one of its frames whose answer already came makes the page wait for that frame
 *   again, so a page is never shown with older HTML than the actor holds.
 * - Every write the actor commits is pushed to its sockets as a small `committed-write`; the
 *   frames whose HTML it changed are read, batched, one read in flight at a time, so answers
 *   land in revision order (a frame whose read is on its way is not asked again: the answer
 *   follows the event on the same socket). A change of fields alone needs no read: the room
 *   carries it. This tab's own edits (by request id) are not read back.
 * - A read answer is never laid over a frame this tab has an edit of unconfirmed, from the
 *   moment the change lands in the store to its save's answer (src/lib/localEdits.ts): the frame
 *   is read again once the edit is confirmed.
 * - A frame the room tells of without HTML this browser holds (made, or moved from a page it
 *   has not read) waits for it (`pendingFrames`) and is read. One the actor does not answer,
 *   or answers with placeholders (`lost`, `failed`), is the room's: its page is asked for whole
 *   (`onRoomPage`). A copy held current is kept over placeholders.
 * - When the socket opens again (a reconnect, a fresh ticket) the actor answers its index
 *   first, and every frame here it holds at a later version than the HTML here is read again.
 * - A frame mid-stream comes from the room, healed; read here it is healed the same way
 *   (`streaming` in the answer). A component's change re-reads the frames here using it.
 *
 * Nothing here runs unless the room's `init` said `actorReads`. If the actor cannot be reached
 * (no ticket, the socket never opens, reads keep going unanswered, the canvas is no longer the
 * actor's), the room is asked to send frames' HTML again (`onActorReadsFailed`).
 */

/** how long a read may go unanswered before the socket is dropped and opened again */
const READ_DEADLINE_MS = 15_000
let readDeadlineMs = READ_DEADLINE_MS

/** Shorten how long a read may go unanswered (tests); left out, the default again. */
export function setActorReadDeadline(ms = READ_DEADLINE_MS) {
  readDeadlineMs = ms
}
/** most frame ids one read names; the actor bounds its answer by size on its own */
const READ_BATCH_IDS = 500
/** waits before the socket is opened again after it closed or could not open, growing */
const RETRY_MS = [500, 2000, 5000]
/** failed opens in a row after which the room is asked to send the HTML instead */
const MAX_FAILED_OPENS = 3
/** reads in a row left unanswered after which the room is asked to send the HTML instead */
const MAX_READ_TIMEOUTS = 2

type Reader = {
  canvasId: string
  socket?: WebSocket
  /** the open under way (its ticket, the socket) */
  abort?: AbortController
  open: boolean
  /** frame ids to read, in the order asked */
  queued: Set<string>
  /** pages being read whole: the frames each still waits on, and every frame it named */
  pages: Map<string, { waiting: Set<string>; asked: string[] }>
  inFlight?: { readId: string; ids: string[]; timer: ReturnType<typeof setTimeout> }
  /** the version of the HTML held here for each frame, as read or as the room sent it */
  htmlAt: Map<string, number>
  /** A contiguous chain of fields-only changes since the HTML we hold.
   * Keep separate from htmlAt so a move never suppresses an actor read. */
  unchangedThrough: Map<string, number>
  /** frames a read answered without (gone from the actor): not asked for again until the room
   *  tells of them anew */
  missing: Set<string>
  failedOpens: number
  /** reads in a row that went unanswered; only an answer resets it, never a socket opening */
  readTimeouts: number
  /** frames whose answer came while this tab had an edit of them unconfirmed (src/lib/localEdits.ts) */
  deferred: Set<string>
  retry?: ReturnType<typeof setTimeout>
  /** a read the actor failed, asked again after a beat */
  again?: ReturnType<typeof setTimeout>
  stopped: boolean
}

let reader: Reader | undefined
let fallback: ((canvasId: string) => void) | undefined
let roomPage: ((pageId: string) => void) | undefined
let unsubscribe: (() => void) | undefined
/* a frame whose answer was held back for a local edit is read once the edit is confirmed */
onLocalEditSettled((frameId) => {
  if (reader?.deferred.delete(frameId)) rereadFrames([frameId])
})

/** What to do when the actor cannot be read: ws.ts joins the room again without `actorReads`. */
export function onActorReadsFailed(run: (canvasId: string) => void) {
  fallback = run
}

/** How to have the room send a page whole (ws.ts sends `page:load`): for frames the actor
 *  answered with placeholders, or did not answer. */
export function onRoomPage(run: (pageId: string) => void) {
  roomPage = run
}

/** Whether this browser reads the open canvas's frames from its actor. */
export function actorReadsActive(canvasId?: string): boolean {
  return !!reader && !reader.stopped && (canvasId === undefined || reader.canvasId === canvasId)
}

/**
 * Room metadata can advance a frame's version ahead of its HTML. Only use
 * the HTML for whole-frame undo once this reader has confirmed that version.
 */
export function actorHtmlCurrent(frame: Pick<Frame, 'canvasId' | 'id' | 'updatedAt'>) {
  if (!reader || reader.stopped || reader.canvasId !== frame.canvasId) return true
  return (
    (reader.unchangedThrough.get(frame.id) ?? reader.htmlAt.get(frame.id)) === frame.updatedAt &&
    !reader.queued.has(frame.id) &&
    !reader.deferred.has(frame.id) &&
    !inFlight(reader, frame.id) &&
    !hasLocalEdit(frame.id)
  )
}

/** Start reading this canvas's frames from its actor (the room's `init` said `actorReads`).
 *  Again for the same canvas (a rejoin), it catches up: the actor's index is asked for, and
 *  every frame newer there than here is read. */
export function startActorReads(canvasId: string) {
  if (reader && !reader.stopped && reader.canvasId === canvasId) {
    catchUp()
    return
  }
  stopActorReads()
  reader = {
    canvasId,
    open: false,
    queued: new Set(),
    pages: new Map(),
    htmlAt: new Map(),
    unchangedThrough: new Map(),
    missing: new Set(),
    failedOpens: 0,
    readTimeouts: 0,
    deferred: new Set(),
    stopped: false,
  }
  unsubscribe = useStore.subscribe((state, previous) => {
    if (state.pendingFrames !== previous.pendingFrames) readPending(state)
  })
  connect(reader)
  readPending(useStore.getState())
}

/** Stop reading (the canvas closed, or the room sends the HTML again). */
export function stopActorReads() {
  unsubscribe?.()
  unsubscribe = undefined
  const current = reader
  reader = undefined
  if (!current) return
  current.stopped = true
  if (current.retry) clearTimeout(current.retry)
  if (current.again) clearTimeout(current.again)
  if (current.inFlight) clearTimeout(current.inFlight.timer)
  current.abort?.abort()
  current.socket?.close()
}

/** Read a page whose frames' HTML is not here (or is stale): its frames as the room listed them. */
export function readPage(pageId: string) {
  const current = reader
  const canvas = useStore.getState().canvas
  if (!current || current.stopped || canvas?.id !== current.canvasId || current.pages.has(pageId)) return
  const asked = pageFrames(canvas, pageId).map((frame) => frame.id)
  current.pages.set(pageId, { waiting: new Set(asked), asked })
  for (const id of asked) {
    current.missing.delete(id)
    current.queued.add(id)
  }
  settlePages(current)
  pump(current)
}

/** Read these frames again (a component they use changed, a stream ended). The room is another
 *  channel than the actor's socket: a read already on its way may have been answered before the
 *  change, so a frame in flight is queued again (the queue holds each frame once). */
export function rereadFrames(frameIds: readonly string[]) {
  const current = reader
  if (!current || current.stopped) return
  const state = useStore.getState()
  for (const id of frameIds) if (readable(state, id)) current.queued.add(id)
  pump(current)
}

/** A component's markup changed: the frames here that hold one of its instances are read again,
 *  since the actor renders them from it. */
export function rereadUsing(componentId: string) {
  const canvas = useStore.getState().canvas
  if (!canvas || !actorReadsActive(canvas.id)) return
  rereadFrames(canvas.frames.filter((frame) => frame.html.includes(componentId)).map((frame) => frame.id))
}

/** A room message or a full server response supplied the frame HTML held here now. */
export function noteRoomHtml(frame: Pick<Frame, 'id' | 'updatedAt'>) {
  noteHtml(frame)
}

/** This tab's own edit, as the actor answered it: its HTML is held at the committed version (the
 *  actor's event for it is not read back). An answer without HTML is read. */
export function noteOwnEdit(frame: { id: string; updatedAt: number; html?: string }) {
  if (frame.html === undefined) return rereadFrames([frame.id])
  noteHtml(frame)
  /* an answer that came during the edit was not taken; the edit's own is newer still */
  reader?.deferred.delete(frame.id)
}

/** Close the reader and forget it (tests). */
export function resetActorReads() {
  stopActorReads()
  resetLocalEdits()
}

function noteHtml(frame: { id: string; updatedAt: number }) {
  const current = reader
  if (!current || current.stopped) return
  if ((current.htmlAt.get(frame.id) ?? -Infinity) < frame.updatedAt) current.htmlAt.set(frame.id, frame.updatedAt)
  if ((current.unchangedThrough.get(frame.id) ?? Infinity) <= frame.updatedAt) current.unchangedThrough.delete(frame.id)
}

/** Ask the actor for its index, which the answer catches up from. */
function catchUp() {
  const current = reader
  if (!current?.open || !current.socket) return
  send(current, { type: 'index' })
}

/** A frame this browser keeps current and may read: known, on a page that is not stale. */
function readable(state: Pick<State, 'canvas' | 'stalePages'>, frameId: string): boolean {
  const canvas = state.canvas
  const frame = canvas?.frames.find((candidate) => candidate.id === frameId)
  return !!frame && !state.stalePages[framePageId(canvas!, frame)]
}

function inFlight(current: Reader, id: string): boolean {
  return !!current.inFlight?.ids.includes(id)
}

function readPending(state: State) {
  const current = reader
  if (!current || current.stopped || state.canvas?.id !== current.canvasId) return
  let added = false
  for (const id of Object.keys(state.pendingFrames)) {
    if (current.missing.has(id) || current.queued.has(id) || inFlight(current, id)) continue
    current.queued.add(id)
    added = true
  }
  if (added) pump(current)
}

function connect(current: Reader) {
  if (current.stopped) return
  const abort = new AbortController()
  current.abort = abort
  void openActorSocket(current.canvasId, { read: '1' }, abort.signal).then(
    ({ socket }) => {
      if (current.stopped || abort.signal.aborted) return socket.close()
      current.socket = socket
      current.open = true
      current.failedOpens = 0
      socket.onmessage = ({ data }) => receive(current, JSON.parse(String(data)) as Received)
      socket.onclose = () => closed(current, socket)
      /* the actor sends its index first, which catches up; what is queued goes now */
      pump(current)
    },
    () => {
      if (current.stopped || abort.signal.aborted) return
      current.failedOpens++
      if (current.failedOpens >= MAX_FAILED_OPENS) return giveUp(current)
      retryLater(current)
    },
  )
}

function closed(current: Reader, socket: WebSocket) {
  if (current.socket !== socket) return
  current.socket = undefined
  current.open = false
  /* a read on its way is asked again on the next socket */
  if (current.inFlight) {
    clearTimeout(current.inFlight.timer)
    for (const id of current.inFlight.ids) current.queued.add(id)
    current.inFlight = undefined
  }
  retryLater(current)
}

function retryLater(current: Reader) {
  if (current.stopped || current.retry) return
  const wait = RETRY_MS[Math.min(current.failedOpens, RETRY_MS.length - 1)]!
  current.retry = setTimeout(() => {
    current.retry = undefined
    connect(current)
  }, wait)
}

function giveUp(current: Reader) {
  const canvasId = current.canvasId
  stopActorReads()
  fallback?.(canvasId)
}

function send(current: Reader, command: FrameCommand) {
  current.socket?.send(JSON.stringify(command))
}

/** Send the next read when none is on its way. */
function pump(current: Reader) {
  if (current.stopped || !current.open || current.inFlight || current.again || !current.queued.size) return
  const ids = [...current.queued].slice(0, READ_BATCH_IDS)
  for (const id of ids) current.queued.delete(id)
  const readId = crypto.randomUUID()
  const timer = setTimeout(() => {
    /* unanswered: the socket is dropped and the read asked again on the next one; reads the
       actor keeps leaving unanswered are the room's to send */
    if (++current.readTimeouts >= MAX_READ_TIMEOUTS) return giveUp(current)
    const socket = current.socket
    socket?.close()
    if (socket) closed(current, socket)
  }, readDeadlineMs)
  current.inFlight = { readId, ids, timer }
  send(current, { type: 'read', readId, ids })
}

type Received =
  | FramesIndex
  | FramesRead
  | { type: 'state_update'; changes: { committed?: FramesEvent | null } }
  | { type: string }

function receive(current: Reader, message: Received) {
  if (current.stopped) return
  if (message.type === 'frames-index') return caughtUp(current, message as FramesIndex)
  if (message.type === 'frames-read') return answered(current, message as FramesRead)
  if (message.type !== 'state_update') return
  const event = (message as { changes: { committed?: FramesEvent | null } }).changes.committed
  if (event) committed(current, event)
}

/** The actor's index: every frame here it holds at a later version than the HTML here. */
function caughtUp(current: Reader, index: FramesIndex) {
  const state = useStore.getState()
  for (const entry of index.frames) {
    if (!readable(state, entry.id) || state.pendingFrames[entry.id] || inFlight(current, entry.id)) continue
    const at = current.htmlAt.get(entry.id)
    if (at === undefined || entry.updatedAt > at) current.queued.add(entry.id)
  }
  pump(current)
}

/** A write the actor committed: the frames whose HTML it changed, here and current, are read. */
function committed(current: Reader, event: FramesEvent) {
  const state = useStore.getState()
  const changed: string[] = []
  if (event.type === 'committed-write') {
    /* this tab's own edit, by its request id (every tab of this browser shares its clientId):
       its answer brought the frame (`noteOwnEdit`) */
    if (event.source.kind === 'browser' && isOwnEdit(event.source.requestId)) return
    for (const frame of event.frames) {
      if (frame.change === 'deleted') {
        current.htmlAt.delete(frame.id)
        current.unchangedThrough.delete(frame.id)
        continue
      }
      if (frame.htmlChanged || frame.change === 'created') {
        current.unchangedThrough.delete(frame.id)
        changed.push(frame.id)
        continue
      }
      // Never bridge a missed HTML write with a later move. Older actors
      // without the preceding version need a full read to establish it.
      const at = current.unchangedThrough.get(frame.id) ?? current.htmlAt.get(frame.id)
      if (at !== undefined && at === frame.previousUpdatedAt && frame.updatedAt !== undefined && frame.updatedAt > at)
        current.unchangedThrough.set(frame.id, frame.updatedAt)
    }
  }
  for (const id of changed) {
    /* a read on its way is answered after this event on the same socket: it is newer */
    if (inFlight(current, id)) continue
    /* a page being read whose answer for this frame came before the commit waits for the
       frame again, so it never shows older HTML than the actor holds */
    const reading = [...current.pages.values()].filter((page) => page.asked.includes(id))
    if (reading.length) {
      for (const page of reading) page.waiting.add(id)
      current.queued.add(id)
      continue
    }
    /* a frame mid-stream comes from the room, chunk by chunk; it is read when the stream ends */
    if (!readable(state, id) || state.streams[id]) continue
    current.queued.add(id)
  }
  pump(current)
}

function answered(current: Reader, answer: FramesRead) {
  const flight = current.inFlight
  if (!flight || flight.readId !== answer.readId) return
  clearTimeout(flight.timer)
  current.inFlight = undefined
  current.readTimeouts = 0
  if (answer.error !== undefined) {
    /* nothing was read: asked again, after a beat */
    for (const id of flight.ids) current.queued.add(id)
    current.again ??= setTimeout(() => {
      current.again = undefined
      pump(current)
    }, RETRY_MS[0])
    return
  }
  const remaining = new Set(answer.remaining)
  const got = new Set(answer.frames.map((frame) => frame.id))
  /* answered with placeholders (the actor lacks a definition, or could not render the frame
     whole): never shown */
  const placeholders = new Set([...(answer.lost ?? []), ...(answer.failed ?? [])])
  /* the frames that did not fit go first next time, in order */
  current.queued = new Set([...answer.remaining, ...current.queued])
  const streaming = new Set(answer.streaming)
  const state = useStore.getState()
  const canvas = state.canvas
  if (!canvas || canvas.id !== current.canvasId) return
  const taken: Frame[] = []
  /* pages the room is asked for whole: frames the actor could not give, with no copy held current */
  const toRoom = new Set<string>()
  const notHeld = (id: string, pageId: string) =>
    !!state.stalePages[pageId] || !!state.pendingFrames[id] || current.pages.has(pageId)
  for (const frame of answer.frames) {
    const held = canvas.frames.find((candidate) => candidate.id === frame.id)
    if (!held) continue
    const pageId = framePageId(canvas, held)
    if (placeholders.has(frame.id)) {
      if (notHeld(frame.id, pageId)) toRoom.add(pageId)
      continue
    }
    /* an edit of this tab's not yet confirmed: this answer is not laid over it */
    if (hasLocalEdit(frame.id)) {
      current.deferred.add(frame.id)
      continue
    }
    /* the HTML here is as new already (a stream's chunk from the room, a later read), pending
       or not, unless the frame is on a page not read */
    if (!state.stalePages[pageId] && (current.htmlAt.get(frame.id) ?? -Infinity) > frame.updatedAt) continue
    taken.push(asFrame(frame, streaming.has(frame.id)))
    noteHtml(frame)
  }
  /* gone from the actor: one waiting for its HTML is the room's to settle */
  for (const id of flight.ids) {
    if (got.has(id) || remaining.has(id)) continue
    current.missing.add(id)
    const held = canvas.frames.find((candidate) => candidate.id === id)
    if (held && state.pendingFrames[id]) toRoom.add(framePageId(canvas, held))
  }
  if (taken.length) useStore.getState().adoptActorFrames(taken)
  for (const page of current.pages.values())
    for (const id of flight.ids) if (!remaining.has(id)) page.waiting.delete(id)
  for (const pageId of toRoom) {
    current.pages.delete(pageId)
    roomPage?.(pageId)
  }
  settlePages(current)
  pump(current)
}

/** Pages whose frames have all been answered are shown from now on. */
function settlePages(current: Reader) {
  for (const [pageId, page] of current.pages) {
    if (page.waiting.size) continue
    current.pages.delete(pageId)
    useStore.getState().markPageRead(pageId, page.asked)
  }
}

/** A frame as the actor answered it, as the store keeps one: a partial document healed. */
function asFrame(frame: ActorFrame, streaming: boolean): Frame {
  return (streaming ? { ...frame, html: healPartialHtml(frame.html) } : frame) as Frame
}
