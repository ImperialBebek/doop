import { env } from '../env.ts'
import { landingPageOf } from '../canvas/components/componentLibrary.ts'
import { canvasPages, openingPageId, pageFrames } from '../../shared/pages.ts'
import { store } from '../canvas/store.ts'
import * as actions from '../canvas/actions.ts'
import { beginOperation, endOperation } from '../canvas/workBudget.ts'
import type { Canvas, Frame } from '../../shared/types.ts'
import { htmlLoaded } from '../canvas/frames/frameHtml.ts'
import { type Conn, room, connRole, connectionFor } from './rooms.ts'
import { send } from './delivery.ts'
import { framesFor, readyFrames } from './broadcast.ts'
import { hasAgentPresence } from './presence.ts'

/** The page a join opens on: the page of the frame the browser's URL links,
 *  else the page it names (or shows, on a rejoin), else the canvas's default
 *  (shared/pages.ts, the same rule the browser follows). */
export function joinPage(canvas: Canvas, msg: { pageId?: unknown; frameId?: unknown }): string {
  const search = new URLSearchParams()
  if (typeof msg.frameId === 'string') search.set('frame', msg.frameId)
  if (typeof msg.pageId === 'string') search.set('page', msg.pageId)
  return openingPageId({ ...canvas, landingPageId: landingPageOf(canvas) }, search.toString())
}

/** most pages one browser keeps in memory by showing them (a prototype's
 *  screens across pages, the editor's page) */
const MAX_SHOWN_PAGES = 20

/** The canvas's pages among those a `pages:shown` names. */
export function shownPages(canvasId: string, pageIds: unknown): Set<string> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !Array.isArray(pageIds)) return new Set()
  const known = new Set(canvasPages(canvas).map((page) => page.id))
  return new Set(
    pageIds.filter((id): id is string => typeof id === 'string' && known.has(id)).slice(0, MAX_SHOWN_PAGES),
  )
}

/** `page:load`: read the page and send its frames whole. From the moment they
 *  are sent this browser gets the page's frames with their HTML, so nothing
 *  written after the read is missed: the room sends in order on one socket. */
export async function sendPage(conn: Conn, pageId: string): Promise<void> {
  const reading = beginOperation('room page:load', conn.canvasId)
  try {
    await readAndSendPage(conn, pageId)
  } finally {
    endOperation(reading)
  }
}

async function readAndSendPage(conn: Conn, pageId: string, attempt = 0): Promise<void> {
  const canvas = store.getCanvas(conn.canvasId)
  if (!canvas || !canvasPages(canvas).some((page) => page.id === pageId)) return
  try {
    await store.loadPages(conn.canvasId, [pageId])
  } catch (error) {
    console.error('[room] could not load a page', conn.canvasId, pageId, error)
    send(conn.ws, { type: 'page:failed', pageId })
    return
  }
  /* closed, or no longer allowed in, while the page was read */
  const gone = () => connectionFor(conn.ws) !== conn || !connRole(conn)
  if (gone()) return
  /* the last wait before the page is sent: the frames it made ready are current */
  const ready = await readyFrames(conn.canvasId, pageId, conn.composes, gone)
  if (gone()) return
  const current = store.getCanvas(conn.canvasId)
  if (!current) return
  const frames = pageFrames(current, pageId)
  /* a frame moved onto the page meanwhile: read again */
  if (!frames.every(htmlLoaded)) {
    if (attempt < 3) return readAndSendPage(conn, pageId, attempt + 1)
    send(conn.ws, { type: 'page:failed', pageId })
    return
  }
  conn.pages.add(pageId)
  send(conn.ws, { type: 'page:frames', pageId, frames: frames.map(framesFor(conn, ready)) as Frame[] })
}

export function startRoomEviction(): void {
  /* frame HTML is loaded per canvas; a canvas nobody has used for
     CANVAS_IDLE_MS gives it back, unless a room, agent or stream is on it.
     Started here, once the room state it asks about exists. */
  store.setInUse((canvasId) => {
    /* an agent or a stream may touch any page; people pin the pages they look at */
    if (hasAgentPresence(canvasId) || actions.isCanvasStreaming(canvasId)) return true
    const pages = new Set<string>()
    for (const conn of room(canvasId)) {
      /* a browser from before page loading holds the whole canvas */
      if (conn.frameViews) continue
      if (!conn.onDemand) return true
      for (const page of conn.shown) pages.add(page)
    }
    return pages.size > 0 && pages
  })
  /* a canvas with anyone in its room stays in memory, whatever page they look at */
  store.setRoomOpen((canvasId) => room(canvasId).size > 0)
  /* a browser keeps the pages it read; one the server let go is no longer kept
     current there, so the browser reads it again before it shows it */
  store.onPageDropped((canvasId, pageId) => {
    for (const conn of room(canvasId)) {
      if (!conn.onDemand || !conn.pages.delete(pageId)) continue
      send(conn.ws, { type: 'page:dropped', pageId })
    }
  })
  setInterval(
    () => {
      const dropped = store.evictIdle(env.CANVAS_IDLE_MS)
      if (dropped) console.log(`[store] dropped the frame HTML of ${dropped} idle page(s)`)
      /* after the pages: a canvas's comments go once it is idle */
      actions.evictIdleComments(env.CANVAS_IDLE_MS)
    },
    Math.min(60_000, Math.max(1_000, env.CANVAS_IDLE_MS / 2)),
  ).unref()
}
