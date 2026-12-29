import { WebSocket } from 'ws'
import { withWireComponents } from '../../shared/components.ts'
import { canvasPages, framePageId } from '../../shared/pages.ts'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { store } from '../canvas/store.ts'
import * as actions from '../canvas/actions.ts'
import { roomSendsHtml } from '../canvas/frames/roomFrames.ts'
import type { Actor, Canvas, Frame, Presence, ServerMessage, WireCanvas, WireFrame } from '../../shared/types.ts'
import {
  carriesHtml,
  frameMeta,
  htmlKey,
  htmlLoaded,
  loadedHtmlLength,
  rendersOnRead,
  withHtml,
} from '../canvas/frames/frameHtml.ts'
import { MAX_PARSE_HERE } from '../canvas/frames/frameMaps.ts'
import { legacyFrame, legacyRestyles, type LegacyFrame } from '../canvas/frames/legacyFrames.ts'
import { writtenFrames, type WrittenFrames } from '../canvas/frames/writeOut.ts'
import { type Conn, openRooms, room } from './rooms.ts'
import { send } from './delivery.ts'

/* What a signed-out guest is not sent: the team's conversation (comments,
   agent tasks and their feedback, the activity feed) and its memory. A guest
   sees the frames; the rest is for people with an account. */
const GUEST_HIDDEN: ReadonlySet<ServerMessage['type']> = new Set([
  'task',
  'feedback',
  'comment',
  'activity',
  'decision',
  'decision:deleted',
  'decision:capture',
  'proposal',
  'guidelines',
  /* an agent's status line is its task's summary (setAgentStatus) */
  'status',
] satisfies ServerMessage['type'][])

/** A presence as a guest sees it: without the status line, which carries
 *  the same task summary GUEST_HIDDEN keeps from them. */
export function guestPresence<P extends Presence>({ status: _status, ...presence }: P): Omit<P, 'status'> {
  return presence
}

/** A room message as a guest may see it, or null when it is withheld. */
function forGuest(msg: ServerMessage): ServerMessage | null {
  if (GUEST_HIDDEN.has(msg.type)) return null
  return msg.type === 'presence:join' ? { ...msg, presence: guestPresence(msg.presence) } : msg
}

/** What `init` brings that a join reads from Postgres. */
const READ_AT_JOIN: ReadonlySet<ServerMessage['type']> = new Set([
  'task',
  'feedback',
  'comment',
  'decision',
  'decision:deleted',
  'proposal',
  'team',
])
/** the joins reading it now, and what their rooms heard of it since they began */
const reads = new Set<{ canvasId: string; heard: ServerMessage[] }>()

/** Keep what the room hears of the lists a join is about to read, until `stop`: the read may have missed it, so the join
 *  sends it after `init`. Hearing of a record that was read already changes nothing. */
export function hearWhileReading(canvasId: string): { heard: readonly ServerMessage[]; stop(): void } {
  const read = { canvasId, heard: [] as ServerMessage[] }
  reads.add(read)
  return { heard: read.heard, stop: () => void reads.delete(read) }
}

/** Send a joined socket what was heard while it was on its way. */
export function sendMissed(ws: WebSocket, heard: readonly ServerMessage[], guest = false) {
  for (const msg of heard) {
    const shown = guest ? forGuest(msg) : msg
    if (shown) send(ws, shown)
  }
}

/** The canvases that hear of a change: the open rooms, and those whose first person is still joining. */
export const listeningCanvases = (): Set<string> =>
  new Set([...openRooms(), ...[...reads].map((read) => read.canvasId)])

export function broadcast(canvasId: string, msg: ServerMessage, excludeClientId?: string) {
  if (READ_AT_JOIN.has(msg.type)) for (const read of reads) if (read.canvasId === canvasId) read.heard.push(msg)
  /* composed once for the connections that cannot compose, however many they are */
  let legacy: LegacyFrame | undefined
  const composed = (frame: WireFrame) => (legacy ??= legacyFrameOf(canvasId, frame))
  for (const c of room(canvasId)) {
    if (excludeClientId && c.presence.clientId === excludeClientId) continue
    const shown = c.userId ? msg : forGuest(msg)
    if (shown) send(c.ws, forPages(c, shown, composed))
  }
  if (msg.type === 'tokens' || msg.type === 'component')
    sharedChanges.set(canvasId, (sharedChanges.get(canvasId) ?? 0) + 1)
  if (msg.type === 'tokens') void restyleForLegacy(canvasId, { tokens: true }, msg.actor)
  if (msg.type === 'component') void restyleForLegacy(canvasId, { componentId: msg.id }, msg.actor)
  if (msg.type === 'frame:created' && !carriesHtml(msg.frame)) followWithHtml(canvasId, msg.frame.id, msg.actor)
  if (msg.type === 'frame:deleted') for (const c of room(canvasId)) c.sent.delete(msg.frameId)
}

/** A frame's composed document for connections that cannot compose. Mid-stream or
 *  mid-playback the document is a prefix: nothing goes into a half-written top. */
function legacyFrameOf<F extends WireFrame>(canvasId: string, frame: F): LegacyFrame<F> {
  return legacyFrame(store.getCanvas(canvasId), frame, { partial: actions.isFrameStreaming(frame.id) })
}

/** A frame as this connection is to get it: its source for a browser that composes,
 *  the composed document for one that does not (what it was sent is remembered). */
function frameFor<F extends WireFrame>(
  conn: Pick<Conn, 'composes' | 'sent' | 'canvasId'>,
  frame: F,
  composed: (frame: F) => LegacyFrame<F> = (source) => legacyFrameOf(conn.canvasId, source),
  written?: WrittenFrames,
): F {
  if (!carriesHtml(frame)) return frame
  if (conn.composes) return written ? written.whole(frame) : frame
  const legacy = composed(frame)
  conn.sent.set(frame.id, legacy.key)
  return legacy.frame
}

function legacyViewers(id: string) {
  return [...room(id)].filter((c) => !c.composes && !c.frameViews && c.ws.readyState === WebSocket.OPEN)
}

/* The room learns of the edit immediately. Only clients that need the server
   to push complete documents wait for the worker. Re-read membership on delivery. */
const restyleForLegacy = legacyRestyles<Conn>({
  canvas: (id) => store.canvasIfLoaded(id),
  viewers: legacyViewers,
  streaming: (id) => actions.isFrameStreaming(id),
  send(frame, to, actor) {
    for (const conn of to) send(conn.ws, { type: 'frame:updated', frame, actor })
  },
  failed(id) {
    for (const c of legacyViewers(id)) c.ws.close(1011, 'could not refresh frame styles')
  },
})

/** Connections from before page loading: they never ask for a page, so every frame is sent to them whole. */
const sentWhole = (id: string) => [...room(id)].filter((c) => !c.onDemand && c.ws.readyState === WebSocket.OPEN)

/* by canvas, the last of the frames on their way to those connections */
const following = new Map<string, Promise<void>>()

/** A frame was announced by its fields alone, its HTML not being in memory (one of a large page just copied).
 *  Connections that never ask for its page are sent it whole after that, one frame after another. */
function followWithHtml(canvasId: string, frameId: string, actor: Actor) {
  if (!sentWhole(canvasId).length) return
  const sending = (following.get(canvasId) ?? Promise.resolve()).then(() => sendWithHtml(canvasId, frameId, actor))
  following.set(canvasId, sending)
  void sending.then(() => {
    if (following.get(canvasId) === sending) following.delete(canvasId)
  })
}

async function sendWithHtml(canvasId: string, frameId: string, actor: Actor): Promise<void> {
  if (!sentWhole(canvasId).length) return
  try {
    await store.loadPages(canvasId, [], [frameId])
    const loaded = () =>
      (store.canvasIfLoaded(canvasId)?.frames ?? []).filter((frame) => frame.id === frameId && htmlLoaded(frame))
    const written = await writtenFrames(canvasId, loaded)
    const [frame] = loaded()
    if (!frame) return
    let legacy: LegacyFrame<Frame> | undefined
    const composed = () => (legacy ??= legacyFrameOf(canvasId, written.whole(frame)))
    for (const c of sentWhole(canvasId))
      send(c.ws, { type: 'frame:updated', frame: frameFor(c, frame, composed, written), actor })
  } catch (error) {
    console.error('[room] could not send a copied frame', canvasId, frameId, error)
    /* joining again sends the canvas whole */
    for (const c of sentWhole(canvasId)) c.ws.close(1011, 'could not send a copied frame')
  }
}

/** A frame on a page this browser has not loaded goes to it without its HTML
 *  (and so does one whose HTML the server does not hold): the browser reads
 *  that page whole when it opens it. */
function forPages(conn: Conn, msg: ServerMessage, composed?: (frame: WireFrame) => LegacyFrame): ServerMessage {
  if (conn.frameViews && conn.frameViews !== 'source') {
    if (msg.type === 'component') return { type: 'views:invalidate', componentId: msg.id }
    if (msg.type === 'tokens') return { type: 'views:invalidate' }
  }
  if (msg.type !== 'frame:created' && msg.type !== 'frame:updated') return msg
  if (conn.frameViews) return { ...msg, frame: frameMeta(msg.frame) }
  const canvas = store.getCanvas(conn.canvasId)
  const pageId = canvas ? framePageId(canvas, msg.frame as Frame) : undefined
  const sendsHtml = roomSendsHtml(conn, pageId, actions.isFrameStreaming(msg.frame.id))
  if (sendsHtml && carriesHtml(msg.frame))
    return conn.composes ? msg : { ...msg, frame: frameFor(conn, msg.frame, composed) }
  return { ...msg, frame: frameMeta(msg.frame) }
}

/** The pages a join is sent with their frames' HTML: `pageId`, `'all'` for a join from before page
 *  loading, or `'none'`, where the whole page is in memory. */
function pagesWithHtml(canvas: Canvas, pageId: string): Set<string> {
  /* 'none': a browser that reads frames from the canvas's actor gets every frame's metadata alone */
  const asked = pageId === 'all' ? canvasPages(canvas).map((page) => page.id) : pageId === 'none' ? [] : [pageId]
  return new Set(asked.filter((id) => store.isPageLoaded(canvas.id, id)))
}

/** The canvas as `init` sends it: every frame's metadata, and the HTML of the
 *  frames on `pageId` (`pagesWithHtml`). Those pages are listed in `loadedPageIds`; the
 *  browser asks for any other with `page:load`. Frames `readyFrames` made ready are taken from
 *  `ready` while they are still current. */
export function canvasForInit(
  canvas: Canvas,
  pageId: string,
  conn: Pick<Conn, 'composes' | 'sent' | 'canvasId' | 'frameViews'>,
  ready: ReadyFrames,
): { canvas: WireCanvas; loadedPageIds: string[] } {
  const loaded = pagesWithHtml(canvas, pageId)
  const send = framesFor(conn, ready)
  const frames = canvas.frames.map((frame) => (loaded.has(framePageId(canvas, frame)) ? send(frame) : frameMeta(frame)))
  if (conn.frameViews && conn.frameViews !== 'source') {
    const { components: _defs, tokens: _tokens, tokenThemes: _themes, ...metadata } = canvas
    return { canvas: { ...metadata, frames }, loadedPageIds: [] }
  }
  return {
    canvas: { ...withWireComponents(canvas), frames, propertyWriter: canvas.frameStore ?? 'server' },
    loadedPageIds: [...loaded],
  }
}

/** how many times the room heard a canvas's tokens or a component change: those are composed
 *  into every frame, so a frame composed before the last change is stale */
const sharedChanges = new Map<string, number>()

/** Frames made ready for one message that carries many of them: written out, and by frame id
 *  composed, from which HTML and at which of the canvas's `sharedChanges`. */
export interface ReadyFrames {
  written: WrittenFrames
  composed: Map<string, { version: symbol; shared: number; legacy: LegacyFrame<WireFrame> }>
}

/** how long `readyFrames` keeps passing over frames that changed while it composed; past it,
 *  on a canvas whose tokens change faster than it composes, the message composes what is stale */
const COMPOSE_AHEAD_MS = 30_000

/** Make the frames a message carries with their HTML ready before it is put together: those of
 *  `pageId`, as `pagesWithHtml` has it, whose pages stay in memory meanwhile. Gathering and
 *  serializing them then does no work per frame. A page or canvas of large frames otherwise holds
 *  the event loop while each is written out and, for a connection that cannot compose, composed. They
 *  are written out on a worker (server/canvas/frames/writeOut.ts) and composed one per turn of the event loop. Waiting
 *  for the next turn (a resolved promise would not do: Node runs every queued microtask before it
 *  reads any I/O) lets the requests and socket messages that queued meanwhile run between frames.
 *
 *  A frame whose HTML, or the canvas's tokens or components, changed meanwhile is stale: it passes
 *  over those again, the same way, until a check finds none left, and that check is the last thing
 *  it does, so it returns with every frame current (or after `COMPOSE_AHEAD_MS`). The caller awaits
 *  nothing between this and its message. A frame an agent is writing is left to the message
 *  (composed as a prefix, it changes on every chunk). It stops once `cancelled` (the socket closed). */
export async function readyFrames(
  canvasId: string,
  pageId: string,
  composes: boolean,
  cancelled: () => boolean,
): Promise<ReadyFrames> {
  const pages = pageId === 'all' ? 'all' : { pages: pageId === 'none' ? [] : [pageId], frames: [] }
  const release = store.hold(canvasId, pages)
  try {
    return await makeReady(canvasId, () => framesWithHtml(canvasId, pageId), composes, cancelled)
  } finally {
    release()
  }
}

function framesWithHtml(canvasId: string, pageId: string): Frame[] {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return []
  const pages = pagesWithHtml(canvas, pageId)
  return canvas.frames.filter((frame) => pages.has(framePageId(canvas, frame)))
}

/** A few small frames are written out as the message is made in less time than a worker takes to start. */
function worthAWorker(frames: readonly Frame[]): readonly Frame[] {
  const length = frames.filter(rendersOnRead).reduce((sum, frame) => sum + loadedHtmlLength(frame), 0)
  return length > MAX_PARSE_HERE ? frames : []
}

async function makeReady(
  canvasId: string,
  select: () => readonly Frame[],
  composes: boolean,
  cancelled: () => boolean,
): Promise<ReadyFrames> {
  const composed: ReadyFrames['composed'] = new Map()
  let written = await writtenFrames(canvasId, () => worthAWorker(select()), cancelled)
  if (composes) return { written, composed }
  const deadline = Date.now() + COMPOSE_AHEAD_MS
  for (;;) {
    const stale = select().filter(
      (frame) => carriesHtml(frame) && !actions.isFrameStreaming(frame.id) && !composedNow(canvasId, frame, composed),
    )
    if (!stale.length || cancelled() || Date.now() > deadline) return { written, composed }
    for (const { id } of stale) {
      await nextTurn()
      if (cancelled()) return { written, composed }
      const frame = store.getCanvas(canvasId)?.frames.find((f) => f.id === id)
      if (!frame || !carriesHtml(frame) || actions.isFrameStreaming(id)) continue
      const shared = sharedChanges.get(canvasId) ?? 0
      composed.set(id, { version: htmlKey(frame), shared, legacy: legacyFrameOf(canvasId, written.whole(frame)) })
    }
    written = await writtenFrames(canvasId, () => worthAWorker(select()), cancelled, written)
  }
}

/** The frame as composed ahead, while its HTML and the canvas's tokens and components are what they were then. */
function composedNow(canvasId: string, frame: WireFrame, composed: ReadyFrames['composed']) {
  const hit = composed.get(frame.id)
  const current = hit && hit.version === htmlKey(frame as Frame) && hit.shared === (sharedChanges.get(canvasId) ?? 0)
  return current ? hit.legacy : undefined
}

/** `frameFor` for a message of many frames: one made ready is sent as it is there, with its other
 *  fields as they are now, and any other is written out and composed here. */
export function framesFor(
  conn: Pick<Conn, 'composes' | 'sent' | 'canvasId'>,
  ready: ReadyFrames,
): (frame: WireFrame) => WireFrame {
  const composed = (frame: WireFrame): LegacyFrame<WireFrame> => {
    const legacy = actions.isFrameStreaming(frame.id) ? undefined : composedNow(conn.canvasId, frame, ready.composed)
    if (!legacy) return legacyFrameOf(conn.canvasId, ready.written.whole(frame))
    return { key: legacy.key, frame: withHtml(frame as Frame, legacy.frame.html as string) }
  }
  return (frame) => frameFor(conn, frame, composed, ready.written)
}
