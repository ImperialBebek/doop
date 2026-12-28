import type { ViewMode } from '../../shared/frameViews.ts'
import type { WebSocket } from 'ws'
import { store } from '../canvas/store.ts'
import type { CanvasRole } from '../../shared/canvasRole.ts'
import type { Frame, Presence } from '../../shared/types.ts'
import type { SentFrames } from '../canvas/frames/legacyFrames.ts'

export interface Conn {
  ws: WebSocket
  canvasId: string
  /** the session's user. Unset for a signed-out guest on a link-shared canvas. */
  userId?: string
  /** what it may do on the canvas, read when it joined and again whenever its access changes
   *  (`refreshRoomRoles`), so a link changed mid-visit takes effect without a reconnect */
  role: CanvasRole
  /** may it mark frames approved (never a silent connection) */
  approver: boolean
  /** the frame a text field is open in, and when its browser last said so (`typing`) */
  typing?: { frameId: string; at: number }
  /** the newest access re-check that started for it (`recheckConnections`) */
  recheck?: number
  presence: Presence
  /** an admin viewing as someone else: receives updates, emits nothing.
   *  Showing their borrowed identity as a live cursor would tell the room
   *  the owner is here when they aren't. */
  silent?: boolean
  /** the pages whose frames this browser was sent with their HTML (`init`,
   *  `page:frames`): it gets their frames' HTML from then on */
  pages: Set<string>
  /** the canvas's pages when it joined: of these, only `pages` come with HTML.
   *  A page made since holds nothing the browser was not sent, so it comes whole */
  joinedPages: Set<string>
  /** the pages this browser shows (`pages:shown`; the page it joined on until
   *  it says): their HTML stays in memory (store.evictIdle). A page it only
   *  read (`page:load` for an export or an undo) is not one of them */
  shown: Set<string>
  /** the browser reads pages as it opens them (its join said `pagesOnDemand`).
   *  One from before (an open tab on an older bundle, the native apps) is sent
   *  the whole canvas and every frame's HTML, as it always was */
  onDemand: boolean
  frameViews?: ViewMode
  /** the browser composes frames itself from the canvas's tokens and components
   *  (its join said `composesFrames`), so it is sent each frame's source. One that
   *  did not say so (the native apps, a tab on an older bundle) renders exactly the
   *  HTML it is sent: it gets every frame composed, and again whenever the tokens or
   *  a component's stylesheet change (`restyleForLegacy`) */
  composes: boolean
  /** the browser reads frames' HTML from the canvas's actor (its join said `actorReads`, on a
   *  canvas kept in an actor when it joined; step 7a): the room sends it frames' metadata,
   *  and only a stream's HTML (server/canvas/frames/roomFrames.ts) */
  actorReads: boolean
  /** legacy connections only: a key of what the canvas supplied to each frame's document
   *  when it was last sent (server/canvas/frames/legacyFrames.ts), so a shared-style change sends just
   *  the frames it restyles */
  sent: SentFrames
}

const conns = new Map<WebSocket, Conn>()

/* Cursor and frame broadcasts visit only this canvas's connections. Both indexes change
   together in joinConnection and leaveConnection. */
const byCanvas = new Map<string, Set<Conn>>()
const emptyRoom: ReadonlySet<Conn> = new Set()

export function room(canvasId: string): ReadonlySet<Conn> {
  return byCanvas.get(canvasId) ?? emptyRoom
}

/** How long a text field counts as being typed in after its last sign of it: one left open must not keep agents out. */
const TYPING_MS = 60_000

/** The name of somebody typing in a frame, if anybody is. */
export function typistIn({ id, canvasId }: Frame, now = Date.now()): string | undefined {
  for (const { typing, presence } of room(canvasId))
    if (typing?.frameId === id && now - typing.at < TYPING_MS) return presence.name
  return undefined
}

/** The canvases with a room open: what a notice for many canvases goes to. */
export function openRooms(): Set<string> {
  return new Set(byCanvas.keys())
}

/** The role one room connection holds (null once its canvas is gone): decided when it joined,
 *  and again whenever its access changes (`refreshRoomRoles`), never per message. */
export function connRole(conn: Conn): CanvasRole | null {
  return store.getCanvas(conn.canvasId) ? conn.role : null
}

export function connectionFor(ws: WebSocket): Conn | undefined {
  return conns.get(ws)
}

export function connections(): IterableIterator<Conn> {
  return conns.values()
}

export function joinConnection(conn: Conn): void {
  if (conns.has(conn.ws)) throw new Error('socket already joined')
  conns.set(conn.ws, conn)
  let members = byCanvas.get(conn.canvasId)
  if (!members) byCanvas.set(conn.canvasId, (members = new Set()))
  members.add(conn)
}

export function leaveConnection(ws: WebSocket): Conn | undefined {
  const conn = conns.get(ws)
  if (!conn) return
  conns.delete(ws)
  const members = byCanvas.get(conn.canvasId)!
  members.delete(conn)
  if (!members.size) byCanvas.delete(conn.canvasId)
  return conn
}
